-- Meta's rolling unique-recipient limit is shared by a Business Portfolio.
-- Bind verified results to the current WhatsApp setup, and keep usage on
-- the portfolio that actually sent the message even if a CRM row is deleted.
CREATE TABLE public.whatsapp_portfolio_quotas (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  phone_number_id TEXT NOT NULL,
  waba_id TEXT NOT NULL,
  portfolio_id TEXT CHECK (portfolio_id ~ '^[0-9]+$'),
  meta_cap INTEGER CHECK (meta_cap BETWEEN 1 AND 1000000),
  waba_name TEXT,
  discovered_at TIMESTAMPTZ,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.whatsapp_portfolio_quotas ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whatsapp_portfolio_quotas FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.whatsapp_portfolio_quotas TO service_role;

ALTER TABLE public.whatsapp_queue_daily_usage ADD COLUMN account_id UUID, ADD COLUMN portfolio_id TEXT;
UPDATE public.whatsapp_queue_daily_usage AS u SET account_id = b.account_id
FROM public.broadcast_recipients AS r JOIN public.broadcasts AS b ON b.id = r.broadcast_id
WHERE r.id = u.recipient_id;

CREATE VIEW public.whatsapp_verified_portfolios WITH (security_invoker = true) AS
SELECT q.account_id, q.portfolio_id, q.meta_cap, q.discovered_at, c.updated_at AS config_updated_at
FROM public.whatsapp_portfolio_quotas AS q
JOIN public.whatsapp_config AS c ON c.account_id = q.account_id
  AND c.phone_number_id = q.phone_number_id AND c.waba_id = q.waba_id
WHERE q.portfolio_id IS NOT NULL;
REVOKE ALL ON public.whatsapp_verified_portfolios FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.whatsapp_verified_portfolios TO service_role;

CREATE FUNCTION public.get_whatsapp_portfolio_quota(p_account_id UUID, p_default_cap INTEGER DEFAULT 240)
RETURNS TABLE(used INTEGER, cap INTEGER, remaining INTEGER, verified BOOLEAN, meta_cap INTEGER, guarded_used INTEGER)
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
      CASE WHEN u.used_at >= v.config_updated_at THEN v.portfolio_id END) AS portfolio_id
    FROM public.whatsapp_queue_daily_usage AS u
    LEFT JOIN public.whatsapp_verified_portfolios AS v ON v.account_id = u.account_id
    WHERE u.used_at > statement_timestamp() - INTERVAL '24 hours'
    UNION ALL
    SELECT q.phone, q.account_id, v.portfolio_id FROM public.whatsapp_message_queue AS q
    LEFT JOIN public.whatsapp_verified_portfolios AS v ON v.account_id = q.account_id
    WHERE q.status = 'processing' AND q.claimed_until > statement_timestamp()
    UNION ALL
    SELECT q.phone, q.account_id, CASE WHEN r.sent_at >= v.config_updated_at THEN v.portfolio_id END
    FROM public.whatsapp_message_queue AS q JOIN public.broadcast_recipients AS r ON r.id = q.id
    LEFT JOIN public.whatsapp_verified_portfolios AS v ON v.account_id = q.account_id
    WHERE q.status = 'sent' AND q.updated_at > statement_timestamp() - INTERVAL '24 hours'
      AND r.sent_at > statement_timestamp() - INTERVAL '24 hours'
      AND NOT EXISTS (SELECT 1 FROM public.whatsapp_queue_daily_usage AS u
        WHERE u.recipient_id = q.id AND u.used_at >= r.sent_at)
  ), usage AS (
    SELECT
      (COUNT(DISTINCT r.phone) FILTER (WHERE r.account_id = p_account_id))::INTEGER AS account_usage,
      (COUNT(DISTINCT r.phone) FILTER (
        WHERE p.portfolio_id IS NULL OR r.portfolio_id IS NULL OR r.portfolio_id = p.portfolio_id
      ))::INTEGER AS guarded_usage
    FROM policy AS p LEFT JOIN recent AS r ON r.phone ~ '^[1-9][0-9]{7,14}$'
  ), effective AS (
    SELECT u.account_usage, u.guarded_usage, p.portfolio_id, p.meta_cap,
      CASE WHEN p.meta_cap > 250 THEN p.meta_cap ELSE LEAST(p.safe_cap, COALESCE(p.meta_cap, p.safe_cap)) END AS cap
    FROM policy AS p CROSS JOIN usage AS u
  )
  SELECT e.account_usage, e.cap, GREATEST(0, e.cap - e.guarded_usage),
         e.portfolio_id IS NOT NULL, e.meta_cap, e.guarded_usage FROM effective AS e;
$$;
REVOKE ALL ON FUNCTION public.get_whatsapp_portfolio_quota(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_whatsapp_portfolio_quota(UUID, INTEGER) TO service_role;

-- Stamp legacy attempts while the settings still match the original sender.
-- A stale or unverified sender stays under the shared safety allowance.
CREATE FUNCTION public.record_whatsapp_portfolio_quota(
  p_account_id UUID, p_phone_number_id TEXT, p_waba_id TEXT, p_portfolio_id TEXT, p_meta_cap INTEGER,
  p_waba_name TEXT DEFAULT NULL
) RETURNS VOID LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  settings_updated_at TIMESTAMPTZ;
BEGIN
  PERFORM pg_advisory_xact_lock(71291, 240);
  SELECT c.updated_at INTO settings_updated_at FROM public.whatsapp_config AS c
  WHERE c.account_id = p_account_id AND c.phone_number_id = p_phone_number_id AND c.waba_id = p_waba_id;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.whatsapp_portfolio_quotas AS q
    (account_id, phone_number_id, waba_id, portfolio_id, meta_cap, waba_name, discovered_at, checked_at)
  VALUES (p_account_id, p_phone_number_id, p_waba_id, p_portfolio_id, p_meta_cap,
    left(p_waba_name, 150), CASE WHEN p_meta_cap IS NOT NULL THEN now() END, now())
  ON CONFLICT (account_id) DO UPDATE SET
    phone_number_id = EXCLUDED.phone_number_id, waba_id = EXCLUDED.waba_id,
    portfolio_id = COALESCE(EXCLUDED.portfolio_id,
      CASE WHEN q.phone_number_id = EXCLUDED.phone_number_id AND q.waba_id = EXCLUDED.waba_id THEN q.portfolio_id END),
    meta_cap = COALESCE(EXCLUDED.meta_cap,
      CASE WHEN q.phone_number_id = EXCLUDED.phone_number_id AND q.waba_id = EXCLUDED.waba_id
        AND (EXCLUDED.portfolio_id IS NULL OR q.portfolio_id = EXCLUDED.portfolio_id) THEN q.meta_cap END),
    waba_name = COALESCE(EXCLUDED.waba_name,
      CASE WHEN q.waba_id = EXCLUDED.waba_id THEN q.waba_name END),
    discovered_at = COALESCE(EXCLUDED.discovered_at,
      CASE WHEN q.phone_number_id = EXCLUDED.phone_number_id AND q.waba_id = EXCLUDED.waba_id
        AND (EXCLUDED.portfolio_id IS NULL OR q.portfolio_id = EXCLUDED.portfolio_id) THEN q.discovered_at END),
    checked_at = EXCLUDED.checked_at;

  IF p_portfolio_id IS NULL THEN RETURN; END IF;
  UPDATE public.whatsapp_queue_daily_usage AS u SET portfolio_id = p_portfolio_id
  WHERE u.account_id = p_account_id AND u.portfolio_id IS NULL
    AND u.used_at >= settings_updated_at AND u.used_at > now() - INTERVAL '24 hours';
END;
$$;
REVOKE ALL ON FUNCTION public.record_whatsapp_portfolio_quota(UUID, TEXT, TEXT, TEXT, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_whatsapp_portfolio_quota(UUID, TEXT, TEXT, TEXT, INTEGER, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_whatsapp_batch(
  batch_limit INTEGER DEFAULT 15,
  daily_cap INTEGER DEFAULT 240,
  p_broadcast_id UUID DEFAULT NULL,
  p_claim_token UUID DEFAULT gen_random_uuid()
) RETURNS SETOF public.whatsapp_message_queue LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  slots INTEGER;
  campaign_account UUID;
BEGIN
  -- Serialize quota checks and reservations even across different senders.
  PERFORM pg_advisory_xact_lock(71291, 240);
  SELECT account_id INTO campaign_account FROM public.broadcasts WHERE id = p_broadcast_id;
  SELECT quota.remaining INTO slots FROM public.get_whatsapp_portfolio_quota(campaign_account, daily_cap) AS quota;
  IF slots <= 0 THEN RETURN; END IF;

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
    LIMIT LEAST(GREATEST(COALESCE(batch_limit, 15), 1), 15, slots)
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

DROP FUNCTION public.begin_whatsapp_queue_send(UUID, UUID, TEXT);
CREATE OR REPLACE FUNCTION public.begin_whatsapp_queue_send(
  p_recipient_id UUID, p_claim_token UUID, p_phone TEXT, p_default_cap INTEGER DEFAULT 240
) RETURNS BOOLEAN LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  campaign_id UUID;
  campaign_account UUID;
  portfolio TEXT;
BEGIN
  SELECT broadcast_id INTO campaign_id FROM public.broadcast_recipients WHERE id = p_recipient_id;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('broadcast-delivery:' || campaign_id::text, 0));
  PERFORM pg_advisory_xact_lock(71291, 240);

  SELECT b.account_id INTO campaign_account FROM public.broadcasts AS b WHERE b.id = campaign_id;
  IF EXISTS (SELECT 1 FROM public.get_whatsapp_portfolio_quota(campaign_account, p_default_cap) AS quota
    WHERE quota.guarded_used > quota.cap) THEN RETURN false; END IF;
  SELECT v.portfolio_id INTO portfolio FROM public.whatsapp_verified_portfolios AS v WHERE v.account_id = campaign_account;

  UPDATE public.broadcast_recipients AS r
  SET attempt_started_at = clock_timestamp(), attempt_count = r.attempt_count + 1
  WHERE r.id = p_recipient_id AND r.status = 'pending' AND r.attempt_started_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.whatsapp_message_queue AS q
      JOIN public.broadcasts AS b ON b.id = q.broadcast_id AND b.status = 'sending'
      JOIN public.contacts AS c ON c.id = r.contact_id AND c.account_id = q.account_id
      WHERE q.id = r.id AND q.status = 'processing' AND q.claim_token = p_claim_token
        AND q.claimed_until > clock_timestamp() AND q.phone = p_phone AND c.phone_normalized = p_phone
    );
  IF NOT FOUND THEN RETURN false; END IF;

  INSERT INTO public.whatsapp_queue_daily_usage (recipient_id, claim_token, phone, account_id, portfolio_id, used_at)
  VALUES (p_recipient_id, p_claim_token, p_phone, campaign_account, portfolio, clock_timestamp() + INTERVAL '10 seconds');
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.begin_whatsapp_queue_send(UUID, UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_whatsapp_queue_send(UUID, UUID, TEXT, INTEGER) TO service_role;
