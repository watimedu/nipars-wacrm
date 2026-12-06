-- The worker reserves a slot before asking Meta to send, then stamps the
-- reservation and the recipient with the same time on API acceptance.
-- A final undeliverable receipt releases just that accepted attempt, even
-- when another campaign has also messaged the same number.
CREATE FUNCTION public.release_whatsapp_undeliverable_quota()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  -- Only a trusted webhook can release usage. Agents can edit campaign
  -- records through the client, so their writes must not free any slots.
  IF current_user = 'service_role' THEN
    DELETE FROM public.whatsapp_queue_daily_usage
    WHERE recipient_id = OLD.id AND used_at = OLD.sent_at;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.release_whatsapp_undeliverable_quota() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_whatsapp_undeliverable_quota() TO service_role;

CREATE TRIGGER release_whatsapp_undeliverable_quota
  AFTER UPDATE OF status, error_message ON public.broadcast_recipients
  FOR EACH ROW WHEN (
    OLD.status = 'sent' AND NEW.status = 'failed' AND NEW.queue_undeliverable
    AND OLD.whatsapp_message_id = NEW.whatsapp_message_id
    AND OLD.delivered_at IS NULL AND OLD.read_at IS NULL AND OLD.replied_at IS NULL
  )
  EXECUTE FUNCTION public.release_whatsapp_undeliverable_quota();

-- Reconcile the current window from recorded terminal receipts. Preserve
-- failed recipients in campaign history, unrelated attempts and unknown
-- outcomes whose reservation cannot be tied to the failed message.
DELETE FROM public.whatsapp_queue_daily_usage AS u
USING public.broadcast_recipients AS r
WHERE u.recipient_id = r.id AND u.used_at = r.sent_at
  AND u.used_at > now() - INTERVAL '24 hours'
  AND r.status = 'failed' AND r.queue_undeliverable
  AND r.whatsapp_message_id IS NOT NULL
  AND r.delivered_at IS NULL AND r.read_at IS NULL AND r.replied_at IS NULL;
