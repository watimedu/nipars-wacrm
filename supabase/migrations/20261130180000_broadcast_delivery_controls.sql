ALTER TABLE public.broadcasts DROP CONSTRAINT broadcasts_status_check;
ALTER TABLE public.broadcasts ADD CONSTRAINT broadcasts_status_check
  CHECK (status IN ('draft', 'scheduled', 'sending', 'paused', 'cancelled', 'sent', 'failed'));

-- Campaign controls and per-message reservations share a transaction lock.
-- Once a stop commits, any later reservation sees a non-sending campaign.
CREATE FUNCTION public.control_broadcast_delivery(
  p_account_id UUID, p_broadcast_id UUID, p_action TEXT
) RETURNS TEXT LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  current_status TEXT;
  target_status TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('broadcast-delivery:' || p_broadcast_id::text, 0));
  SELECT status INTO current_status FROM public.broadcasts
    WHERE id = p_broadcast_id AND account_id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;

  target_status := CASE
    WHEN p_action = 'pause' AND current_status IN ('sending', 'paused') THEN 'paused'
    WHEN p_action = 'resume' AND current_status = 'paused' THEN 'sending'
    WHEN p_action = 'cancel' AND current_status IN ('sending', 'paused', 'cancelled') THEN 'cancelled'
    WHEN p_action = 'delete' THEN 'cancelled'
    ELSE NULL
  END;
  IF target_status IS NULL THEN RETURN 'invalid_status'; END IF;

  UPDATE public.broadcasts SET status = target_status
    WHERE id = p_broadcast_id AND status <> target_status;
  RETURN target_status;
END;
$$;

REVOKE ALL ON FUNCTION public.control_broadcast_delivery(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.control_broadcast_delivery(UUID, UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.begin_whatsapp_queue_send(
  p_recipient_id UUID, p_claim_token UUID, p_phone TEXT
) RETURNS BOOLEAN LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  campaign_id UUID;
BEGIN
  SELECT broadcast_id INTO campaign_id FROM public.broadcast_recipients WHERE id = p_recipient_id;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('broadcast-delivery:' || campaign_id::text, 0));
  PERFORM pg_advisory_xact_lock(71291, 240);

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

  INSERT INTO public.whatsapp_queue_daily_usage (recipient_id, claim_token, phone, used_at)
  VALUES (p_recipient_id, p_claim_token, p_phone, clock_timestamp() + INTERVAL '10 seconds');
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.requeue_broadcast_recipients(
  p_account_id UUID, p_broadcast_id UUID, p_recipient_ids UUID[], p_rate_limited_only BOOLEAN
) RETURNS INTEGER LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  requeued INTEGER;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('broadcast-delivery:' || p_broadcast_id::text, 0));
  PERFORM 1 FROM public.broadcasts AS b
    WHERE b.account_id = p_account_id AND b.id = p_broadcast_id
      AND b.status IN ('sending', 'sent', 'failed');
  IF NOT FOUND THEN RETURN 0; END IF;

  UPDATE public.broadcast_recipients AS r
    SET status = 'pending', attempt_count = 0, next_attempt_at = NULL,
        attempt_started_at = NULL, whatsapp_message_id = NULL, error_message = NULL,
        queue_rate_limited = false, queue_error_at = NULL
    WHERE r.broadcast_id = p_broadcast_id AND r.id = ANY(p_recipient_ids)
      AND r.status = 'failed' AND NOT r.queue_skipped_opt_out AND NOT r.queue_undeliverable
      AND (NOT p_rate_limited_only OR r.queue_rate_limited)
      AND NOT EXISTS (
        SELECT 1 FROM public.contacts AS c JOIN public.contact_exclusions AS e
          ON e.account_id = c.account_id AND e.phone_normalized = c.phone_normalized
        WHERE c.id = r.contact_id AND c.account_id = p_account_id
      );
  GET DIAGNOSTICS requeued = ROW_COUNT;

  IF requeued > 0 OR EXISTS (
    SELECT 1 FROM public.broadcast_recipients AS r
    WHERE r.broadcast_id = p_broadcast_id AND r.status = 'pending' AND NOT r.queue_undeliverable AND r.id = ANY(p_recipient_ids)
  ) THEN
    UPDATE public.broadcasts AS b SET status = 'sending' WHERE b.id = p_broadcast_id;
  END IF;
  RETURN requeued;
END;
$$;

CREATE OR REPLACE FUNCTION public.requeue_whatsapp_delivery_failure(
  p_message_id TEXT, p_error_message TEXT, p_retry_seconds INTEGER[], p_rate_limited BOOLEAN
) RETURNS BOOLEAN LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  campaign_id UUID;
BEGIN
  SELECT broadcast_id INTO campaign_id FROM public.broadcast_recipients
    WHERE whatsapp_message_id = p_message_id AND status = 'sent';
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('broadcast-delivery:' || campaign_id::text, 0));
  UPDATE public.broadcast_recipients AS r
    SET status = 'pending', whatsapp_message_id = NULL, attempt_started_at = NULL,
        attempt_count = greatest(1, r.attempt_count), error_message = p_error_message,
        queue_rate_limited = p_rate_limited, queue_error_at = now(),
        next_attempt_at = now() + make_interval(secs => p_retry_seconds[greatest(1, r.attempt_count)])
    FROM public.broadcasts AS b
    WHERE b.id = campaign_id AND b.id = r.broadcast_id AND b.status IN ('sending', 'paused', 'sent', 'failed')
      AND r.whatsapp_message_id = p_message_id AND r.status = 'sent'
      AND NOT r.queue_skipped_opt_out AND NOT r.queue_undeliverable
      AND greatest(1, r.attempt_count) <= cardinality(p_retry_seconds);

  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.broadcasts SET status = 'sending' WHERE id = campaign_id AND status IN ('sent', 'failed');
  RETURN true;
END;
$$;

-- A worker finishing an earlier request must not overwrite a stop.
CREATE OR REPLACE FUNCTION public.keep_broadcast_open_for_pending_retries()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF OLD.status IN ('paused', 'cancelled') OR EXISTS (
    SELECT 1 FROM public.broadcast_recipients
    WHERE broadcast_id = NEW.id AND status = 'pending'
  ) THEN
    NEW.status := OLD.status;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER keep_broadcast_open_for_pending_retries ON public.broadcasts;
CREATE TRIGGER keep_broadcast_open_for_pending_retries
  BEFORE UPDATE OF status ON public.broadcasts FOR EACH ROW
  WHEN (
    (OLD.status = 'cancelled' AND NEW.status IS DISTINCT FROM OLD.status)
    OR (OLD.status IN ('sending', 'paused') AND NEW.status IN ('sent', 'failed'))
  )
  EXECUTE FUNCTION public.keep_broadcast_open_for_pending_retries();
