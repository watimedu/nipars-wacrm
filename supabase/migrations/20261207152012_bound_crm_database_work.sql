-- Cancel abandoned API transactions while allowing the connection pool to
-- reuse ordinary idle connections. Existing statement limits still apply.
ALTER ROLE authenticator SET idle_in_transaction_session_timeout = '60s';

CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_broadcast_created
  ON public.broadcast_recipients (broadcast_id, created_at DESC);

-- One indexed lookup handles both inbox messages and known broadcast receipts.
CREATE FUNCTION public.find_whatsapp_status_target(p_account_id UUID, p_wamid TEXT)
RETURNS TABLE(messages JSONB, is_broadcast BOOLEAN)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT COALESCE((
    SELECT jsonb_agg(jsonb_build_object('id', m.id, 'conversation_id', m.conversation_id, 'status', m.status))
    FROM public.messages AS m
    JOIN public.conversations AS c ON c.id = m.conversation_id
    WHERE m.message_id = p_wamid AND c.account_id = p_account_id
  ), '[]'::jsonb), EXISTS (
    SELECT 1 FROM public.broadcast_recipients AS r
    JOIN public.broadcasts AS b ON b.id = r.broadcast_id
    WHERE r.whatsapp_message_id = p_wamid AND b.account_id = p_account_id
  );
$$;

REVOKE ALL ON FUNCTION public.find_whatsapp_status_target(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_whatsapp_status_target(UUID, TEXT) TO service_role;
