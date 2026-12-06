-- Meta's 131026 is terminal for the affected campaign recipient.
-- Historical delivery webhooks and new send failures store the code in
-- the error text. Keep it on the recipient for the campaign's history.
ALTER TABLE public.broadcast_recipients ADD COLUMN queue_undeliverable BOOLEAN
  GENERATED ALWAYS AS (coalesce(error_message ~
    '^(Retrying \(attempt [0-9]+ of [0-9]+ failed\): )?(\[131026\]|\(#131026\))([[:space:]]|$)',
    false)) STORED;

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

CREATE OR REPLACE FUNCTION public.sync_whatsapp_message_queue()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  queue_status TEXT;
BEGIN
  IF NEW.queue_undeliverable THEN
    DELETE FROM public.whatsapp_message_queue WHERE id = NEW.id;
    RETURN NEW;
  END IF;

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

DROP TRIGGER sync_whatsapp_message_queue ON public.broadcast_recipients;
CREATE TRIGGER sync_whatsapp_message_queue
  AFTER INSERT OR UPDATE OF status, attempt_count, attempt_started_at, next_attempt_at, error_message
  ON public.broadcast_recipients FOR EACH ROW EXECUTE FUNCTION public.sync_whatsapp_message_queue();

UPDATE public.broadcast_recipients
SET status = 'failed', attempt_started_at = NULL, next_attempt_at = NULL,
    queue_rate_limited = false
WHERE queue_undeliverable
  AND (status <> 'failed' OR attempt_started_at IS NOT NULL OR next_attempt_at IS NOT NULL OR queue_rate_limited);

DELETE FROM public.whatsapp_message_queue AS q
USING public.broadcast_recipients AS r
WHERE q.id = r.id AND r.queue_undeliverable;

ALTER TABLE public.broadcast_recipients ADD CONSTRAINT broadcast_recipient_undeliverable_is_failed
  CHECK (NOT queue_undeliverable OR (status = 'failed' AND next_attempt_at IS NULL
    AND attempt_started_at IS NULL AND NOT queue_rate_limited));

-- A retryable delivery receipt can arrive after the send request was
-- accepted. Requeue once per WAMID and keep the original attempt budget.
CREATE FUNCTION public.requeue_whatsapp_delivery_failure(
  p_message_id TEXT, p_error_message TEXT, p_retry_seconds INTEGER[], p_rate_limited BOOLEAN
) RETURNS BOOLEAN LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  campaign_id UUID;
BEGIN
  UPDATE public.broadcast_recipients AS r
    SET status = 'pending', whatsapp_message_id = NULL, attempt_started_at = NULL,
        attempt_count = greatest(1, r.attempt_count), error_message = p_error_message,
        queue_rate_limited = p_rate_limited, queue_error_at = now(),
        next_attempt_at = now() + make_interval(secs => p_retry_seconds[greatest(1, r.attempt_count)])
    FROM public.broadcasts AS b
    WHERE b.id = r.broadcast_id AND b.status IN ('sending', 'sent', 'failed')
      AND r.whatsapp_message_id = p_message_id AND r.status = 'sent'
      AND NOT r.queue_skipped_opt_out AND NOT r.queue_undeliverable
      AND greatest(1, r.attempt_count) <= cardinality(p_retry_seconds)
    RETURNING r.broadcast_id INTO campaign_id;

  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.broadcasts SET status = 'sending' WHERE id = campaign_id AND status IN ('sent', 'failed');
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.requeue_whatsapp_delivery_failure(TEXT, TEXT, INTEGER[], BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.requeue_whatsapp_delivery_failure(TEXT, TEXT, INTEGER[], BOOLEAN)
  TO service_role;

-- Finalization can race with a receipt that just added a pending retry.
-- Check work again with the campaign row locked before recording completion.
CREATE FUNCTION public.keep_broadcast_open_for_pending_retries()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.broadcast_recipients
    WHERE broadcast_id = NEW.id AND status = 'pending'
  ) THEN
    NEW.status := 'sending';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER keep_broadcast_open_for_pending_retries
  BEFORE UPDATE OF status ON public.broadcasts FOR EACH ROW
  WHEN (OLD.status = 'sending' AND NEW.status IN ('sent', 'failed'))
  EXECUTE FUNCTION public.keep_broadcast_open_for_pending_retries();
