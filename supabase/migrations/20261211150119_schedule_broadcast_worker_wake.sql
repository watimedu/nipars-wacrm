-- Reuse the same rolling usage snapshot for quota enforcement and wake timing.
CREATE FUNCTION public.get_whatsapp_portfolio_quota_snapshot(
  p_account_id UUID, p_default_cap INTEGER, p_include_next_slot BOOLEAN
) RETURNS TABLE(used INTEGER, cap INTEGER, remaining INTEGER, verified BOOLEAN, meta_cap INTEGER,
  guarded_used INTEGER, next_slot_at TIMESTAMPTZ)
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH target AS (
    SELECT (
      SELECT v.portfolio_id FROM public.whatsapp_verified_portfolios AS v WHERE v.account_id = p_account_id
    ) AS portfolio_id, LEAST(GREATEST(COALESCE(p_default_cap, 240), 1), 250) AS safe_cap
  ), policy AS (
    SELECT t.portfolio_id, t.safe_cap, (
      SELECT MIN(v.meta_cap) FROM public.whatsapp_verified_portfolios AS v
      WHERE v.portfolio_id = t.portfolio_id AND v.discovered_at >= statement_timestamp() - INTERVAL '24 hours'
    ) AS meta_cap FROM target AS t
  ), recent AS (
    SELECT u.phone, u.account_id, COALESCE(u.portfolio_id,
      CASE WHEN u.used_at >= v.config_updated_at THEN v.portfolio_id END) AS portfolio_id,
      u.used_at + INTERVAL '24 hours' AS expires_at
    FROM public.whatsapp_queue_daily_usage AS u
    LEFT JOIN public.whatsapp_verified_portfolios AS v ON v.account_id = u.account_id
    WHERE u.used_at > statement_timestamp() - INTERVAL '24 hours'
    UNION ALL
    SELECT q.phone, q.account_id, v.portfolio_id, q.claimed_until
    FROM public.whatsapp_message_queue AS q
    LEFT JOIN public.whatsapp_verified_portfolios AS v ON v.account_id = q.account_id
    WHERE q.status = 'processing' AND q.claimed_until > statement_timestamp()
    UNION ALL
    SELECT q.phone, q.account_id, CASE WHEN r.sent_at >= v.config_updated_at THEN v.portfolio_id END,
      LEAST(q.updated_at, r.sent_at) + INTERVAL '24 hours'
    FROM public.whatsapp_message_queue AS q JOIN public.broadcast_recipients AS r ON r.id = q.id
    LEFT JOIN public.whatsapp_verified_portfolios AS v ON v.account_id = q.account_id
    WHERE q.status = 'sent' AND q.updated_at > statement_timestamp() - INTERVAL '24 hours'
      AND r.sent_at > statement_timestamp() - INTERVAL '24 hours'
      AND NOT EXISTS (SELECT 1 FROM public.whatsapp_queue_daily_usage AS u
        WHERE u.recipient_id = q.id AND u.used_at >= r.sent_at)
  ), phones AS MATERIALIZED (
    SELECT r.phone, BOOL_OR(r.account_id = p_account_id) AS in_account,
      MAX(r.expires_at) FILTER (
        WHERE p.portfolio_id IS NULL OR r.portfolio_id IS NULL OR r.portfolio_id = p.portfolio_id
      ) AS guarded_expiry
    FROM recent AS r CROSS JOIN policy AS p
    WHERE r.phone ~ '^[1-9][0-9]{7,14}$'
    GROUP BY r.phone
  ), usage AS (
    SELECT
      (COUNT(*) FILTER (WHERE in_account))::INTEGER AS account_usage,
      COUNT(guarded_expiry)::INTEGER AS guarded_usage
    FROM phones
  ), effective AS (
    SELECT u.account_usage, u.guarded_usage, p.portfolio_id, p.meta_cap,
      CASE WHEN p.meta_cap > 250 THEN p.meta_cap ELSE LEAST(p.safe_cap, COALESCE(p.meta_cap, p.safe_cap)) END AS cap
    FROM policy AS p CROSS JOIN usage AS u
  )
  SELECT e.account_usage, e.cap, GREATEST(0, e.cap - e.guarded_usage),
    e.portfolio_id IS NOT NULL, e.meta_cap, e.guarded_usage,
    CASE WHEN p_include_next_slot AND e.guarded_usage >= e.cap THEN (
      -- The cap-th latest per-phone expiry is when usage falls below the cap.
      SELECT guarded_expiry FROM phones WHERE guarded_expiry IS NOT NULL
      ORDER BY guarded_expiry DESC LIMIT 1 OFFSET (e.cap - 1)
    ) END
  FROM effective AS e;
$$;

REVOKE ALL ON FUNCTION public.get_whatsapp_portfolio_quota_snapshot(UUID, INTEGER, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_whatsapp_portfolio_quota_snapshot(UUID, INTEGER, BOOLEAN) TO service_role;

CREATE OR REPLACE FUNCTION public.get_whatsapp_portfolio_quota(p_account_id UUID, p_default_cap INTEGER DEFAULT 240)
RETURNS TABLE(used INTEGER, cap INTEGER, remaining INTEGER, verified BOOLEAN, meta_cap INTEGER, guarded_used INTEGER)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT q.used, q.cap, q.remaining, q.verified, q.meta_cap, q.guarded_used
  FROM public.get_whatsapp_portfolio_quota_snapshot(p_account_id, p_default_cap, false) AS q;
$$;

CREATE OR REPLACE FUNCTION public.get_broadcast_worker_plan(p_default_cap INTEGER)
RETURNS JSONB
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH campaign_windows AS MATERIALIZED (
    SELECT b.id, b.account_id, b.updated_at,
      GREATEST(statement_timestamp(), s.locked_until, s.cooldown_until,
        b.delivery_locked_at + INTERVAL '2 minutes',
        CASE WHEN b.status = 'scheduled' THEN b.scheduled_at END) AS available_at
    FROM public.broadcasts AS b
    LEFT JOIN public.broadcast_queue_senders AS s ON s.account_id = b.account_id
    WHERE b.status IN ('sending', 'scheduled')
  ), work AS MATERIALIZED (
    SELECT b.id, b.account_id, b.updated_at,
      (NOT EXISTS (SELECT 1 FROM public.broadcast_recipients AS r
        WHERE r.broadcast_id = b.id AND r.status = 'pending')
        OR EXISTS (SELECT 1 FROM public.broadcast_recipients AS r
          WHERE r.broadcast_id = b.id AND r.status = 'pending' AND r.attempt_started_at IS NOT NULL)
      ) AS needs_maintenance,
      LEAST(
        (SELECT q.next_retry_at FROM public.whatsapp_message_queue AS q
          JOIN public.broadcast_recipients AS r ON r.id = q.id AND r.status = 'pending'
          WHERE q.broadcast_id = b.id AND q.account_id = b.account_id AND q.status = 'pending'
          ORDER BY q.next_retry_at, q.created_at, q.id LIMIT 1),
        (SELECT MIN(GREATEST(q.next_retry_at, q.claimed_until)) FROM public.whatsapp_message_queue AS q
          JOIN public.broadcast_recipients AS r ON r.id = q.id AND r.status = 'pending'
          WHERE q.broadcast_id = b.id AND q.account_id = b.account_id AND q.status = 'processing'
            AND q.claimed_until IS NOT NULL)
      ) AS recipient_at
    FROM campaign_windows AS b WHERE b.available_at <= statement_timestamp()
  ), quotas AS MATERIALIZED (
    SELECT a.account_id, q.used, q.cap, q.remaining, q.next_slot_at
    FROM (SELECT DISTINCT account_id FROM work WHERE recipient_at <= statement_timestamp()) AS a
    CROSS JOIN LATERAL public.get_whatsapp_portfolio_quota_snapshot(a.account_id, p_default_cap, true) AS q
  ), timed_work AS (
    SELECT w.id, w.updated_at, CASE
      WHEN w.needs_maintenance THEN statement_timestamp()
      WHEN q.remaining = 0 THEN q.next_slot_at
      WHEN w.recipient_at IS NOT NULL THEN GREATEST(w.recipient_at, statement_timestamp())
    END AS ready_at
    FROM work AS w LEFT JOIN quotas AS q ON q.account_id = w.account_id AND w.recipient_at <= statement_timestamp()
  ), ready AS (
    SELECT id, updated_at FROM timed_work WHERE ready_at <= statement_timestamp()
    ORDER BY updated_at, id LIMIT 25
  ), timing AS (
    SELECT LEAST((SELECT MIN(ready_at) FROM timed_work),
      (SELECT MIN(available_at) FROM campaign_windows WHERE available_at > statement_timestamp())
    ) AS next_work_at
  )
  SELECT jsonb_build_object(
    'nextWorkAt', next_work_at,
    'wakeAt', next_work_at - INTERVAL '30 minutes',
    'broadcastIds', COALESCE((SELECT jsonb_agg(id ORDER BY updated_at, id) FROM ready), '[]'::jsonb),
    'blockedQuotas', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'accountId', account_id, 'used', used, 'cap', cap, 'remaining', remaining
    )) FROM quotas WHERE remaining = 0), '[]'::jsonb)
  ) FROM timing;
$$;
