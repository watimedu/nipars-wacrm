-- One conservative rolling cap for all CRM queue senders. Meta shares its
-- quota at the portfolio level and a CRM account does not identify a portfolio.
CREATE TABLE IF NOT EXISTS public.whatsapp_queue_daily_usage (
  recipient_id UUID NOT NULL,
  claim_token UUID NOT NULL,
  phone TEXT NOT NULL,
  used_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (recipient_id, claim_token)
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_queue_daily_usage_at
  ON public.whatsapp_queue_daily_usage (used_at);
CREATE INDEX IF NOT EXISTS idx_whatsapp_queue_daily_reservations
  ON public.whatsapp_message_queue (claimed_until) WHERE status = 'processing';
CREATE INDEX IF NOT EXISTS idx_whatsapp_queue_daily_sent
  ON public.whatsapp_message_queue (updated_at) WHERE status = 'sent';

ALTER TABLE public.whatsapp_queue_daily_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whatsapp_queue_daily_usage FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.whatsapp_queue_daily_usage TO service_role;

-- Seed recent accepted and interrupted legacy sends, including messages
-- whose delivery receipt later marked them failed. Keep usage if the
-- operator deletes the campaign before the rolling window elapses.
INSERT INTO public.whatsapp_queue_daily_usage (recipient_id, claim_token, phone, used_at)
SELECT r.id, '00000000-0000-0000-0000-000000000000'::uuid,
       COALESCE(NULLIF(q.phone, ''), c.phone_normalized),
       GREATEST(r.sent_at, r.attempt_started_at + INTERVAL '10 seconds')
FROM public.broadcast_recipients AS r
JOIN public.broadcasts AS b ON b.id = r.broadcast_id
LEFT JOIN public.whatsapp_message_queue AS q ON q.id = r.id
LEFT JOIN public.contacts AS c ON c.id = r.contact_id AND c.account_id = b.account_id
WHERE (r.sent_at > now() - INTERVAL '24 hours' OR r.attempt_started_at > now() - INTERVAL '24 hours')
  AND COALESCE(NULLIF(q.phone, ''), c.phone_normalized) ~ '^[1-9][0-9]{7,14}$'
ON CONFLICT (recipient_id, claim_token) DO NOTHING;

CREATE OR REPLACE FUNCTION public.get_whatsapp_24h_usage()
RETURNS INTEGER LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT COUNT(DISTINCT phone)::integer FROM (
    SELECT phone FROM public.whatsapp_queue_daily_usage
      WHERE used_at > statement_timestamp() - INTERVAL '24 hours'
    UNION ALL
    SELECT phone FROM public.whatsapp_message_queue
      WHERE status = 'processing' AND claimed_until > statement_timestamp()
    UNION ALL
    -- Covers a preceding release during rollout. The immutable attempt
    -- ledger is used for acceptance and failures in the capped worker.
    SELECT q.phone FROM public.whatsapp_message_queue AS q
    JOIN public.broadcast_recipients AS r ON r.id = q.id
      WHERE q.status = 'sent' AND q.updated_at > statement_timestamp() - INTERVAL '24 hours'
        AND r.sent_at > statement_timestamp() - INTERVAL '24 hours'
        AND NOT EXISTS (
          SELECT 1 FROM public.whatsapp_queue_daily_usage AS u
          WHERE u.recipient_id = q.id AND u.used_at >= r.sent_at
        )
  ) AS recipients
  WHERE phone ~ '^[1-9][0-9]{7,14}$';
$$;

-- Keep one RPC signature. Existing named callers can omit daily_cap,
-- and the normal worker continues to pass its campaign and lease token.
DROP FUNCTION IF EXISTS public.claim_whatsapp_batch(INTEGER);
DROP FUNCTION IF EXISTS public.claim_whatsapp_batch(INTEGER, UUID, UUID);
CREATE OR REPLACE FUNCTION public.claim_whatsapp_batch(
  batch_limit INTEGER DEFAULT 15,
  daily_cap INTEGER DEFAULT 240,
  p_broadcast_id UUID DEFAULT NULL,
  p_claim_token UUID DEFAULT gen_random_uuid()
) RETURNS SETOF public.whatsapp_message_queue LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  remaining INTEGER;
BEGIN
  -- Serialize quota checks and reservations even across different senders.
  PERFORM pg_advisory_xact_lock(71291, 240);
  remaining := LEAST(GREATEST(COALESCE(daily_cap, 240), 1), 250) - public.get_whatsapp_24h_usage();
  IF remaining <= 0 THEN RETURN; END IF;

  RETURN QUERY WITH due AS (
    SELECT q.id, COALESCE(c.phone_normalized, '') AS phone
    FROM public.whatsapp_message_queue AS q
    JOIN public.broadcasts AS b ON b.id = q.broadcast_id AND b.account_id = q.account_id
    JOIN public.broadcast_recipients AS r ON r.id = q.id AND r.status = 'pending'
    LEFT JOIN public.contacts AS c ON c.id = r.contact_id AND c.account_id = q.account_id
    WHERE (p_broadcast_id IS NULL OR b.id = p_broadcast_id) AND b.status = 'sending'
      AND q.next_retry_at <= clock_timestamp()
      AND (q.status = 'pending' OR (q.status = 'processing' AND q.claimed_until <= clock_timestamp()))
      AND NOT EXISTS (
        SELECT 1 FROM public.broadcast_queue_senders AS s WHERE s.account_id = q.account_id AND s.cooldown_until > clock_timestamp()
      )
    ORDER BY q.next_retry_at, q.created_at, q.id
    LIMIT LEAST(GREATEST(COALESCE(batch_limit, 15), 1), 15, remaining)
    FOR UPDATE OF q SKIP LOCKED
  ), claimed AS (
    UPDATE public.whatsapp_message_queue AS q
    SET status = 'processing', phone = due.phone, claim_token = p_claim_token,
        claimed_until = clock_timestamp() + INTERVAL '2 minutes', updated_at = clock_timestamp()
    FROM due WHERE q.id = due.id RETURNING q.*
  )
  SELECT * FROM claimed ORDER BY next_retry_at, created_at, id;
END;
$$;

-- Convert a short-lived batch reservation into durable usage immediately
-- before a request can reach Meta. A crash or ambiguous response keeps it.
CREATE OR REPLACE FUNCTION public.begin_whatsapp_queue_send(
  p_recipient_id UUID, p_claim_token UUID, p_phone TEXT
) RETURNS BOOLEAN LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(71291, 240);

  UPDATE public.broadcast_recipients AS r
  SET attempt_started_at = clock_timestamp(), attempt_count = r.attempt_count + 1
  WHERE r.id = p_recipient_id AND r.status = 'pending' AND r.attempt_started_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.whatsapp_message_queue AS q
      JOIN public.contacts AS c ON c.id = r.contact_id AND c.account_id = q.account_id
      WHERE q.id = r.id AND q.status = 'processing' AND q.claim_token = p_claim_token
        AND q.claimed_until > clock_timestamp() AND q.phone = p_phone AND c.phone_normalized = p_phone
    );
  IF NOT FOUND THEN RETURN false; END IF;

  INSERT INTO public.whatsapp_queue_daily_usage (recipient_id, claim_token, phone, used_at)
  VALUES (p_recipient_id, p_claim_token, p_phone, clock_timestamp() + INTERVAL '10 seconds');
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.cleanup_old_whatsapp_queue()
RETURNS void LANGUAGE sql SET search_path = '' AS $$
  DELETE FROM public.whatsapp_message_queue
    WHERE status IN ('sent', 'skipped_opt_out', 'cancelled_opt_out') AND updated_at < now() - INTERVAL '7 days';
  DELETE FROM public.whatsapp_queue_daily_usage WHERE used_at < now() - INTERVAL '7 days';
$$;

REVOKE ALL ON FUNCTION public.claim_whatsapp_batch(INTEGER, INTEGER, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_whatsapp_24h_usage() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.begin_whatsapp_queue_send(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_batch(INTEGER, INTEGER, UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_whatsapp_24h_usage() TO service_role;
GRANT EXECUTE ON FUNCTION public.begin_whatsapp_queue_send(UUID, UUID, TEXT) TO service_role;
