-- Keep the opt-out and consent checks in the same request as the send
-- reservation. The existing reservation function still enforces the quota,
-- claim token, lease, broadcast state and current recipient phone.
CREATE FUNCTION public.prepare_whatsapp_queue_send(
  p_recipient_id UUID, p_claim_token UUID, p_phone TEXT, p_default_cap INTEGER
) RETURNS TEXT LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  campaign_id UUID;
  campaign_account UUID;
BEGIN
  SELECT r.broadcast_id, b.account_id INTO campaign_id, campaign_account
  FROM public.broadcast_recipients AS r
  JOIN public.broadcasts AS b ON b.id = r.broadcast_id
  WHERE r.id = p_recipient_id AND r.status = 'pending';
  IF NOT FOUND THEN RETURN 'unavailable'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('broadcast-delivery:' || campaign_id::text, 0));
  PERFORM pg_advisory_xact_lock(71291, 240);
  IF EXISTS (SELECT 1 FROM public.contact_exclusions AS e
    WHERE e.account_id = campaign_account AND e.phone_normalized = p_phone) THEN
    RETURN 'excluded';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.contacts AS c WHERE c.account_id = campaign_account
    AND c.phone_normalized = p_phone AND c.consent_status = 'granted') THEN
    RETURN 'no_consent';
  END IF;
  IF public.begin_whatsapp_queue_send(p_recipient_id, p_claim_token, p_phone, p_default_cap) THEN
    RETURN 'started';
  END IF;
  RETURN 'unavailable';
END;
$$;

REVOKE ALL ON FUNCTION public.prepare_whatsapp_queue_send(UUID, UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prepare_whatsapp_queue_send(UUID, UUID, TEXT, INTEGER) TO service_role;

-- Record Meta's acceptance and stamp the quota reservation atomically. Take
-- the recipient lock first, the same order as the failed-delivery trigger.
CREATE FUNCTION public.confirm_whatsapp_queue_send(
  p_recipient_id UUID, p_claim_token UUID, p_message_id TEXT, p_sent_at TIMESTAMPTZ
) RETURNS VOID LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.broadcast_recipients WHERE id = p_recipient_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  UPDATE public.whatsapp_queue_daily_usage SET used_at = p_sent_at
  WHERE recipient_id = p_recipient_id AND claim_token = p_claim_token;
  IF NOT FOUND THEN RAISE EXCEPTION 'Send quota reservation is missing'; END IF;

  UPDATE public.broadcast_recipients
  SET status = 'sent', sent_at = p_sent_at, whatsapp_message_id = p_message_id,
    error_message = NULL, attempt_started_at = NULL, next_attempt_at = NULL,
    queue_rate_limited = false, queue_error_at = NULL
  WHERE id = p_recipient_id AND status = 'pending';
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_whatsapp_queue_send(UUID, UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_whatsapp_queue_send(UUID, UUID, TEXT, TIMESTAMPTZ) TO service_role;
