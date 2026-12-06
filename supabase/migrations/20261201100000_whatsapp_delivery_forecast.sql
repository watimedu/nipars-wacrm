-- Read-only, service-role snapshot for the delivery queue calendar. No
-- phone numbers or message text are returned. Competing campaigns are
-- included so a shared portfolio's remaining allowance isn't counted twice.
CREATE FUNCTION public.get_whatsapp_delivery_forecast_inputs(p_default_cap INTEGER DEFAULT 240)
RETURNS JSONB LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH queue_rows AS MATERIALIZED (
    SELECT q.account_id, q.broadcast_id, b.status, v.portfolio_id,
      (q.status = 'processing' AND q.claimed_until > statement_timestamp()
        AND r.attempt_started_at > statement_timestamp() - INTERVAL '15 seconds') AS sending_now,
      CASE WHEN b.status IN ('sending', 'scheduled') AND r.attempt_started_at IS NULL
          AND v.portfolio_id IS NOT NULL AND a.status = 'active' AND cfg.status = 'connected'
        THEN GREATEST(statement_timestamp(), q.next_retry_at, s.cooldown_until,
          CASE WHEN b.status = 'scheduled' THEN b.scheduled_at END)
      END AS ready_at,
      q.created_at
    FROM public.whatsapp_message_queue AS q
    JOIN public.broadcasts AS b ON b.id = q.broadcast_id AND b.account_id = q.account_id
    JOIN public.broadcast_recipients AS r ON r.id = q.id AND r.status = 'pending'
    JOIN public.accounts AS a ON a.id = q.account_id
    LEFT JOIN public.whatsapp_config AS cfg ON cfg.account_id = q.account_id
    LEFT JOIN public.whatsapp_verified_portfolios AS v ON v.account_id = q.account_id
    LEFT JOIN public.broadcast_queue_senders AS s ON s.account_id = q.account_id
    WHERE q.status IN ('pending', 'processing')
      AND (b.status IN ('sending', 'scheduled', 'paused') OR
        (b.status = 'cancelled' AND q.status = 'processing' AND q.claimed_until > statement_timestamp()
          AND r.attempt_started_at > statement_timestamp() - INTERVAL '15 seconds'))
  ), campaigns AS (
    SELECT account_id, broadcast_id,
      (COUNT(*) FILTER (WHERE sending_now))::INTEGER AS sending_now,
      (COUNT(*) FILTER (WHERE sending_now IS NOT TRUE AND status <> 'cancelled'))::INTEGER AS pending
    FROM queue_rows GROUP BY account_id, broadcast_id
  ), entries AS (
    SELECT broadcast_id, portfolio_id, ready_at, MIN(created_at) AS priority, COUNT(*)::INTEGER AS count
    FROM queue_rows WHERE ready_at IS NOT NULL
    GROUP BY broadcast_id, portfolio_id, ready_at
    ORDER BY ready_at, priority, broadcast_id
    LIMIT 20000
  ), groups AS (
    SELECT portfolio_id, MIN(account_id::text)::UUID AS sample_account FROM queue_rows
    WHERE ready_at IS NOT NULL GROUP BY portfolio_id
  ), policies AS (
    SELECT g.portfolio_id, p.cap FROM groups AS g
    CROSS JOIN LATERAL public.get_whatsapp_portfolio_quota(g.sample_account, p_default_cap) AS p
  ), recent AS (
    SELECT u.phone, u.used_at + INTERVAL '24 hours' AS expires_at,
      COALESCE(u.portfolio_id, CASE WHEN u.used_at >= v.config_updated_at THEN v.portfolio_id END) AS portfolio_id
    FROM public.whatsapp_queue_daily_usage AS u
    LEFT JOIN public.whatsapp_verified_portfolios AS v ON v.account_id = u.account_id
    WHERE u.used_at > statement_timestamp() - INTERVAL '24 hours'
    UNION ALL
    SELECT q.phone, r.sent_at + INTERVAL '24 hours',
      CASE WHEN r.sent_at >= v.config_updated_at THEN v.portfolio_id END
    FROM public.whatsapp_message_queue AS q JOIN public.broadcast_recipients AS r ON r.id = q.id
    LEFT JOIN public.whatsapp_verified_portfolios AS v ON v.account_id = q.account_id
    WHERE q.status = 'sent' AND q.updated_at > statement_timestamp() - INTERVAL '24 hours'
      AND r.sent_at > statement_timestamp() - INTERVAL '24 hours'
      AND NOT EXISTS (SELECT 1 FROM public.whatsapp_queue_daily_usage AS u
        WHERE u.recipient_id = q.id AND u.used_at >= r.sent_at)
  ), expiries AS (
    SELECT p.portfolio_id, r.phone, MAX(r.expires_at) AS expires_at
    FROM policies AS p JOIN recent AS r ON r.portfolio_id IS NULL OR r.portfolio_id = p.portfolio_id
    WHERE r.phone ~ '^[1-9][0-9]{7,14}$' GROUP BY p.portfolio_id, r.phone
  )
  SELECT jsonb_build_object(
    'observedAt', statement_timestamp(),
    'campaigns', COALESCE((SELECT jsonb_agg(jsonb_build_object('accountId', account_id, 'id', broadcast_id,
      'sendingNow', sending_now, 'pending', pending)) FROM campaigns), '[]'::JSONB),
    'entries', COALESCE((SELECT jsonb_agg(jsonb_build_object('campaignId', broadcast_id, 'portfolioId', portfolio_id,
      'readyAt', ready_at, 'count', count) ORDER BY ready_at, priority, broadcast_id) FROM entries), '[]'::JSONB),
    'portfolios', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', p.portfolio_id, 'cap', p.cap,
      'expiries', COALESCE((SELECT jsonb_agg(e.expires_at ORDER BY e.expires_at DESC) FROM (
        SELECT expires_at FROM expiries WHERE portfolio_id = p.portfolio_id
        ORDER BY expires_at DESC LIMIT p.cap
      ) AS e), '[]'::JSONB))) FROM policies AS p), '[]'::JSONB)
  );
$$;
REVOKE ALL ON FUNCTION public.get_whatsapp_delivery_forecast_inputs(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_whatsapp_delivery_forecast_inputs(INTEGER) TO service_role;
