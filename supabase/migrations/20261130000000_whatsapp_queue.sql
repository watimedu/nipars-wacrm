-- Extend the existing campaign queue and retain delivery history. The
-- sender row coordinates campaigns belonging to the same college.
CREATE TABLE IF NOT EXISTS public.broadcast_queue_senders (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  lease_token UUID,
  locked_until TIMESTAMPTZ,
  cooldown_until TIMESTAMPTZ,
  rate_limit_code INTEGER,
  rate_limit_count INTEGER NOT NULL DEFAULT 0 CHECK (rate_limit_count >= 0)
);

ALTER TABLE public.broadcast_queue_senders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.broadcast_queue_senders FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.broadcast_queue_senders TO service_role;

ALTER TABLE public.broadcast_recipients
  ADD COLUMN IF NOT EXISTS queue_skipped_opt_out BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS queue_rate_limited BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS queue_error_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_pending_contact
  ON public.broadcast_recipients (contact_id, broadcast_id)
  WHERE status = 'pending' AND attempt_started_at IS NULL;

CREATE OR REPLACE FUNCTION public.claim_broadcast_queue_sender(
  p_account_id UUID, p_token UUID, p_locked_until TIMESTAMPTZ
) RETURNS TABLE(rate_limit_count INTEGER)
LANGUAGE sql
SET search_path = ''
AS $$
  INSERT INTO public.broadcast_queue_senders AS sender (account_id, lease_token, locked_until)
  VALUES (p_account_id, p_token, p_locked_until)
  ON CONFLICT (account_id) DO UPDATE
     SET lease_token = EXCLUDED.lease_token, locked_until = EXCLUDED.locked_until
   WHERE (sender.locked_until IS NULL OR sender.locked_until <= now())
     AND (sender.cooldown_until IS NULL OR sender.cooldown_until <= now())
  RETURNING sender.rate_limit_count;
$$;

REVOKE ALL ON FUNCTION public.claim_broadcast_queue_sender(UUID, UUID, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_broadcast_queue_sender(UUID, UUID, TIMESTAMPTZ) TO service_role;

-- Recheck exclusions on insertion for both the dashboard and API.
CREATE OR REPLACE FUNCTION public.skip_excluded_broadcast_recipient()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.status = 'pending' AND EXISTS (
    SELECT 1 FROM public.broadcasts AS b
    JOIN public.contacts AS c ON c.id = NEW.contact_id AND c.account_id = b.account_id
    JOIN public.contact_exclusions AS e
      ON e.account_id = b.account_id AND e.phone_normalized = c.phone_normalized
    WHERE b.id = NEW.broadcast_id
  ) THEN
    NEW.status := 'failed';
    NEW.queue_skipped_opt_out := true;
    NEW.error_message := 'Not sent: number is on the opt-out / exclusion list';
    NEW.queue_error_at := now();
    NEW.next_attempt_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_excluded_broadcast_recipients()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.broadcast_recipients AS r
     SET status = 'failed', queue_skipped_opt_out = true, queue_rate_limited = false,
         error_message = 'Not sent: number is on the opt-out / exclusion list',
         queue_error_at = now(), next_attempt_at = NULL
    FROM public.contacts AS c, public.broadcasts AS b
   WHERE r.contact_id = c.id AND r.broadcast_id = b.id
     AND c.account_id = NEW.account_id AND b.account_id = NEW.account_id
     AND c.phone_normalized = NEW.phone_normalized
     AND r.status = 'pending' AND r.attempt_started_at IS NULL;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.skip_excluded_broadcast_recipient() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cancel_excluded_broadcast_recipients() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS skip_excluded_broadcast_recipient ON public.broadcast_recipients;
CREATE TRIGGER skip_excluded_broadcast_recipient BEFORE INSERT ON public.broadcast_recipients
  FOR EACH ROW EXECUTE FUNCTION public.skip_excluded_broadcast_recipient();

DROP TRIGGER IF EXISTS cancel_excluded_broadcast_recipients ON public.contact_exclusions;
CREATE TRIGGER cancel_excluded_broadcast_recipients AFTER INSERT ON public.contact_exclusions
  FOR EACH ROW EXECUTE FUNCTION public.cancel_excluded_broadcast_recipients();

-- Persist upload batches and their schedule in a single transaction.
CREATE OR REPLACE FUNCTION public.enqueue_broadcast_with_recipients(
  p_account_id UUID, p_user_id UUID, p_name TEXT, p_template_name TEXT,
  p_template_language TEXT, p_total_recipients INTEGER, p_contact_ids UUID[],
  p_template_params JSONB, p_scheduled_at TIMESTAMPTZ
) RETURNS TABLE(broadcast_id UUID, recipient_id UUID, contact_id UUID)
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  created RECORD;
  campaign_id UUID;
  batch_start INTEGER;
BEGIN
  IF p_total_recipients <> cardinality(p_contact_ids) OR p_total_recipients < 1 OR
     jsonb_typeof(p_template_params) IS DISTINCT FROM 'array' OR
     jsonb_array_length(p_template_params) <> p_total_recipients OR
     EXISTS (SELECT 1 FROM jsonb_array_elements(p_template_params) AS params WHERE jsonb_typeof(params) <> 'array') THEN
    RAISE EXCEPTION 'Every campaign recipient must have one template parameter array' USING ERRCODE = '22023';
  END IF;

  FOR created IN SELECT * FROM public.create_broadcast_with_recipients(
    p_account_id, p_user_id, p_name, p_template_name, p_template_language,
    p_total_recipients, p_contact_ids[1:500], jsonb_path_query_array(p_template_params, '$[0 to 499]')
  ) LOOP
    campaign_id := created.broadcast_id;
    broadcast_id := created.broadcast_id;
    recipient_id := created.recipient_id;
    contact_id := created.contact_id;
    RETURN NEXT;
  END LOOP;

  FOR batch_start IN 501..p_total_recipients BY 500 LOOP
    RETURN QUERY
    INSERT INTO public.broadcast_recipients AS inserted (broadcast_id, contact_id, status, template_params)
    SELECT campaign_id, c.id, 'pending', p_template_params -> (c.ordinal - 1)::int
      FROM unnest(p_contact_ids) WITH ORDINALITY AS c(id, ordinal)
     WHERE c.ordinal BETWEEN batch_start AND batch_start + 499
    RETURNING inserted.broadcast_id, inserted.id, inserted.contact_id;
  END LOOP;

  IF p_scheduled_at IS NOT NULL THEN
    UPDATE public.broadcasts AS b SET status = 'scheduled', scheduled_at = p_scheduled_at
     WHERE b.account_id = p_account_id AND b.id = campaign_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_broadcast_with_recipients(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_broadcast_with_recipients(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB, TIMESTAMPTZ)
  TO service_role;

-- Retry requested rows and reopen their campaign in one transaction.
CREATE OR REPLACE FUNCTION public.requeue_broadcast_recipients(
  p_account_id UUID, p_broadcast_id UUID, p_recipient_ids UUID[], p_rate_limited_only BOOLEAN
) RETURNS INTEGER LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  requeued INTEGER;
BEGIN
  PERFORM 1 FROM public.broadcasts AS b
    WHERE b.account_id = p_account_id AND b.id = p_broadcast_id
      AND b.status IN ('sending', 'sent', 'failed');
  IF NOT FOUND THEN RETURN 0; END IF;

  UPDATE public.broadcast_recipients AS r
    SET status = 'pending', attempt_count = 0, next_attempt_at = NULL,
        attempt_started_at = NULL, whatsapp_message_id = NULL, error_message = NULL,
        queue_rate_limited = false, queue_error_at = NULL
    WHERE r.broadcast_id = p_broadcast_id AND r.id = ANY(p_recipient_ids)
      AND r.status = 'failed' AND NOT r.queue_skipped_opt_out
      AND (NOT p_rate_limited_only OR r.queue_rate_limited)
      AND NOT EXISTS (
        SELECT 1 FROM public.contacts AS c JOIN public.contact_exclusions AS e
          ON e.account_id = c.account_id AND e.phone_normalized = c.phone_normalized
        WHERE c.id = r.contact_id AND c.account_id = p_account_id
      );
  GET DIAGNOSTICS requeued = ROW_COUNT;

  IF requeued > 0 OR EXISTS (
    SELECT 1 FROM public.broadcast_recipients AS r
    WHERE r.broadcast_id = p_broadcast_id AND r.status = 'pending' AND r.id = ANY(p_recipient_ids)
  ) THEN
    UPDATE public.broadcasts AS b SET status = 'sending' WHERE b.id = p_broadcast_id;
  END IF;
  RETURN requeued;
END;
$$;

REVOKE ALL ON FUNCTION public.requeue_broadcast_recipients(UUID, UUID, UUID[], BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.requeue_broadcast_recipients(UUID, UUID, UUID[], BOOLEAN)
  TO service_role;

-- The operational queue can be pruned independently of the CRM's
-- recipient history. Both the queue and exclusions are tenant-scoped.
CREATE TABLE IF NOT EXISTS public.whatsapp_opt_outs (
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  reason TEXT NOT NULL,
  opted_out_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, phone),
  FOREIGN KEY (account_id, phone) REFERENCES public.contact_exclusions(account_id, phone_normalized) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.whatsapp_message_queue (
  id UUID PRIMARY KEY REFERENCES public.broadcast_recipients(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  broadcast_id UUID NOT NULL REFERENCES public.broadcasts(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  template_name TEXT NOT NULL,
  language_code TEXT NOT NULL DEFAULT 'en',
  template_variables JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'skipped_opt_out', 'cancelled_opt_out')),
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  error_log TEXT,
  meta_message_id TEXT,
  claim_token UUID,
  claimed_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wa_queue_status_retry
  ON public.whatsapp_message_queue (status, next_retry_at)
  WHERE status IN ('pending', 'processing');
CREATE INDEX IF NOT EXISTS idx_wa_queue_broadcast_retry
  ON public.whatsapp_message_queue (broadcast_id, next_retry_at, created_at, id)
  WHERE status IN ('pending', 'processing');

ALTER TABLE public.whatsapp_message_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_opt_outs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whatsapp_message_queue, public.whatsapp_opt_outs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.whatsapp_message_queue, public.whatsapp_opt_outs TO service_role;

CREATE OR REPLACE FUNCTION public.sync_whatsapp_opt_out()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO public.whatsapp_opt_outs (account_id, phone, reason, opted_out_at)
    VALUES (NEW.account_id, NEW.phone_normalized, NEW.reason, NEW.created_at)
    ON CONFLICT (account_id, phone) DO UPDATE SET reason = EXCLUDED.reason, opted_out_at = EXCLUDED.opted_out_at;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_opted_out_queue_insert()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.status = 'pending' AND EXISTS (
    SELECT 1 FROM public.whatsapp_opt_outs AS e WHERE e.account_id = NEW.account_id AND e.phone = NEW.phone
  ) THEN
    NEW.status := 'skipped_opt_out';
    NEW.error_log := 'Not sent: number is on the opt-out / exclusion list';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_whatsapp_message_queue()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  queue_status TEXT;
BEGIN
  queue_status := CASE
    WHEN NEW.queue_skipped_opt_out AND TG_OP = 'INSERT' THEN 'skipped_opt_out'
    WHEN NEW.queue_skipped_opt_out THEN 'cancelled_opt_out'
    WHEN NEW.status = 'pending' AND NEW.attempt_started_at IS NOT NULL THEN 'processing'
    WHEN NEW.status IN ('pending', 'failed') THEN NEW.status
    ELSE 'sent'
  END;

  -- Delivery and read receipts belong to CRM history. They must never
  -- recreate a previously expired operational queue row.
  IF TG_OP = 'UPDATE' AND OLD.status IN ('sent', 'delivered', 'read', 'replied') AND NEW.status <> 'pending' THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.whatsapp_message_queue AS q (
    id, account_id, broadcast_id, phone, template_name, language_code, template_variables,
    status, retry_count, next_retry_at, error_log, meta_message_id, created_at
  )
  SELECT NEW.id, b.account_id, b.id, coalesce(c.phone_normalized, ''), b.template_name, b.template_language,
    coalesce(NEW.template_params, '[]'::jsonb), queue_status, NEW.attempt_count,
    coalesce(NEW.next_attempt_at, now()), NEW.error_message, NEW.whatsapp_message_id, coalesce(NEW.created_at, now())
  FROM public.broadcasts AS b
  LEFT JOIN public.contacts AS c ON c.id = NEW.contact_id AND c.account_id = b.account_id
  WHERE b.id = NEW.broadcast_id
  ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status,
    retry_count = EXCLUDED.retry_count, next_retry_at = EXCLUDED.next_retry_at,
    phone = EXCLUDED.phone, error_log = EXCLUDED.error_log, meta_message_id = EXCLUDED.meta_message_id,
    claim_token = CASE WHEN EXCLUDED.status = 'processing' THEN q.claim_token END,
    claimed_until = CASE WHEN EXCLUDED.status = 'processing' THEN q.claimed_until END,
    updated_at = now();

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_whatsapp_opt_out() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prevent_opted_out_queue_insert() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_whatsapp_message_queue() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sync_whatsapp_opt_out ON public.contact_exclusions;
CREATE TRIGGER sync_whatsapp_opt_out AFTER INSERT ON public.contact_exclusions
  FOR EACH ROW EXECUTE FUNCTION public.sync_whatsapp_opt_out();

DROP TRIGGER IF EXISTS prevent_opted_out_queue_insert ON public.whatsapp_message_queue;
CREATE TRIGGER prevent_opted_out_queue_insert BEFORE INSERT ON public.whatsapp_message_queue
  FOR EACH ROW EXECUTE FUNCTION public.prevent_opted_out_queue_insert();

DROP TRIGGER IF EXISTS sync_whatsapp_message_queue ON public.broadcast_recipients;
CREATE TRIGGER sync_whatsapp_message_queue AFTER INSERT OR UPDATE OF status, attempt_count, attempt_started_at, next_attempt_at
  ON public.broadcast_recipients FOR EACH ROW EXECUTE FUNCTION public.sync_whatsapp_message_queue();

INSERT INTO public.whatsapp_opt_outs (account_id, phone, reason, opted_out_at)
  SELECT account_id, phone_normalized, reason, created_at FROM public.contact_exclusions
  ON CONFLICT (account_id, phone) DO NOTHING;

-- Bring pending campaigns across without resending or repopulating history.
UPDATE public.broadcast_recipients AS r SET status = 'failed', queue_skipped_opt_out = true,
    error_message = 'Not sent: number is on the opt-out / exclusion list', queue_error_at = now(), next_attempt_at = NULL
  FROM public.broadcasts AS b, public.contacts AS c, public.whatsapp_opt_outs AS e
 WHERE r.broadcast_id = b.id AND r.contact_id = c.id AND c.account_id = b.account_id
   AND e.account_id = b.account_id AND e.phone = c.phone_normalized
   AND r.status = 'pending' AND r.attempt_started_at IS NULL;

UPDATE public.broadcast_recipients AS r SET next_attempt_at = next_attempt_at
 WHERE r.status = 'pending' AND NOT EXISTS (SELECT 1 FROM public.whatsapp_message_queue AS q WHERE q.id = r.id);

CREATE OR REPLACE FUNCTION public.claim_whatsapp_batch(
  batch_limit INTEGER DEFAULT 15, p_broadcast_id UUID DEFAULT NULL,
  p_claim_token UUID DEFAULT gen_random_uuid()
) RETURNS SETOF public.whatsapp_message_queue LANGUAGE sql SET search_path = '' AS $$
  WITH due AS (
    SELECT q.id FROM public.whatsapp_message_queue AS q
    JOIN public.broadcasts AS b ON b.id = q.broadcast_id AND b.account_id = q.account_id
    WHERE (p_broadcast_id IS NULL OR b.id = p_broadcast_id) AND b.status = 'sending'
      AND q.next_retry_at <= now()
      AND (q.status = 'pending' OR (q.status = 'processing' AND q.claimed_until <= now()))
      AND NOT EXISTS (
        SELECT 1 FROM public.broadcast_queue_senders AS s WHERE s.account_id = q.account_id AND s.cooldown_until > now()
      )
    ORDER BY q.next_retry_at, q.created_at, q.id
    LIMIT LEAST(GREATEST(coalesce(batch_limit, 15), 1), 15)
    FOR UPDATE OF q SKIP LOCKED
  ), claimed AS (
    UPDATE public.whatsapp_message_queue AS q SET status = 'processing',
      claim_token = p_claim_token, claimed_until = now() + INTERVAL '2 minutes', updated_at = now()
    FROM due WHERE q.id = due.id RETURNING q.*
  )
  SELECT * FROM claimed ORDER BY next_retry_at, created_at, id;
$$;

CREATE OR REPLACE FUNCTION public.cleanup_old_whatsapp_queue()
RETURNS void LANGUAGE sql SET search_path = '' AS $$
  DELETE FROM public.whatsapp_message_queue
    WHERE status IN ('sent', 'skipped_opt_out', 'cancelled_opt_out') AND updated_at < now() - INTERVAL '7 days';
$$;

REVOKE ALL ON FUNCTION public.claim_whatsapp_batch(INTEGER, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cleanup_old_whatsapp_queue() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_batch(INTEGER, UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_old_whatsapp_queue() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron') THEN
    CREATE EXTENSION IF NOT EXISTS pg_cron;
    PERFORM cron.schedule('cleanup-wa-queue-daily', '0 3 * * *', 'SELECT public.cleanup_old_whatsapp_queue()');
  END IF;
END;
$$;
