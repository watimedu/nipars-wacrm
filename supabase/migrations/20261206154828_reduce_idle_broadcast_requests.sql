-- Keep the minute tick, but evaluate due work and rolling quota together
-- before taking any leases or writing to campaigns.
CREATE FUNCTION public.get_broadcast_worker_plan(p_default_cap INTEGER)
RETURNS JSONB
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH available AS MATERIALIZED (
    SELECT b.id, b.account_id, b.updated_at
    FROM public.broadcasts AS b
    LEFT JOIN public.broadcast_queue_senders AS s ON s.account_id = b.account_id
    WHERE (b.status = 'sending' OR (b.status = 'scheduled'
      AND (b.scheduled_at IS NULL OR b.scheduled_at <= statement_timestamp())))
      AND (b.delivery_locked_at IS NULL OR b.delivery_locked_at < statement_timestamp() - INTERVAL '2 minutes')
      AND (s.locked_until IS NULL OR s.locked_until <= statement_timestamp())
      AND (s.cooldown_until IS NULL OR s.cooldown_until <= statement_timestamp())
  ), work AS MATERIALIZED (
    SELECT b.*,
      NOT EXISTS (SELECT 1 FROM public.broadcast_recipients AS r
        WHERE r.broadcast_id = b.id AND r.status = 'pending') AS needs_finalization,
      EXISTS (SELECT 1 FROM public.broadcast_recipients AS r
        WHERE r.broadcast_id = b.id AND r.status = 'pending' AND r.attempt_started_at IS NOT NULL) AS needs_recovery,
      EXISTS (SELECT 1 FROM public.whatsapp_message_queue AS q
        JOIN public.broadcast_recipients AS r ON r.id = q.id AND r.status = 'pending'
        WHERE q.broadcast_id = b.id AND q.account_id = b.account_id
          AND q.next_retry_at <= statement_timestamp()
          AND (q.status = 'pending' OR (q.status = 'processing' AND q.claimed_until <= statement_timestamp()))) AS has_due_recipients
    FROM available AS b
  ), quotas AS MATERIALIZED (
    SELECT a.account_id, q.used, q.cap, q.remaining
    FROM (SELECT DISTINCT account_id FROM work WHERE has_due_recipients) AS a
    CROSS JOIN LATERAL public.get_whatsapp_portfolio_quota(a.account_id, p_default_cap) AS q
  ), ready AS (
    SELECT w.id, w.updated_at
    FROM work AS w LEFT JOIN quotas AS q ON q.account_id = w.account_id
    WHERE w.needs_finalization OR w.needs_recovery OR (w.has_due_recipients AND q.remaining > 0)
    ORDER BY w.updated_at, w.id
    LIMIT 25
  )
  SELECT jsonb_build_object(
    'broadcastIds', COALESCE((SELECT jsonb_agg(id ORDER BY updated_at, id) FROM ready), '[]'::jsonb),
    'blockedQuotas', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'accountId', account_id, 'used', used, 'cap', cap, 'remaining', remaining
    )) FROM quotas WHERE remaining = 0), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION public.get_broadcast_worker_plan(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_broadcast_worker_plan(INTEGER) TO service_role;

-- The worker needs credentials only when a portfolio is due for a Meta check.
CREATE FUNCTION public.get_whatsapp_portfolio_configs_due()
RETURNS TABLE(account_id UUID, phone_number_id TEXT, waba_id TEXT, access_token TEXT)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT c.account_id, c.phone_number_id, c.waba_id, c.access_token
  FROM public.whatsapp_config AS c
  LEFT JOIN public.whatsapp_portfolio_quotas AS q ON q.account_id = c.account_id
    AND q.phone_number_id = c.phone_number_id AND q.waba_id = c.waba_id
  WHERE c.status = 'connected' AND c.waba_id IS NOT NULL
    AND (q.account_id IS NULL OR (
      q.checked_at <= statement_timestamp() - INTERVAL '10 minutes'
      AND (q.portfolio_id IS NULL OR q.meta_cap IS NULL OR q.discovered_at IS NULL
        OR q.discovered_at <= statement_timestamp() - INTERVAL '6 hours')
    ))
  ORDER BY q.checked_at NULLS FIRST, c.account_id
  LIMIT 12;
$$;

REVOKE ALL ON FUNCTION public.get_whatsapp_portfolio_configs_due() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_whatsapp_portfolio_configs_due() TO service_role;
