CREATE OR REPLACE FUNCTION public.is_account_member(
  target_account_id UUID, min_role public.account_role_enum DEFAULT 'viewer'
) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p JOIN public.accounts a ON a.id = p.account_id
    WHERE p.user_id = auth.uid() AND a.id = target_account_id AND a.status = 'active'
      -- The enum is ordered owner, admin, agent, viewer.
      AND p.account_role <= min_role
  );
$$;

-- The caller may still read their own account's approval/suspension status.
ALTER POLICY accounts_select ON public.accounts USING (
  EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = auth.uid() AND p.account_id = accounts.id)
);

ALTER POLICY notifications_select ON public.notifications USING (
  auth.uid() = user_id AND public.is_account_member(account_id)
);
ALTER POLICY notifications_update ON public.notifications USING (
  auth.uid() = user_id AND public.is_account_member(account_id)
) WITH CHECK (auth.uid() = user_id AND public.is_account_member(account_id));

ALTER TABLE public.contacts ADD CONSTRAINT contacts_id_account_unique UNIQUE (id, account_id);
ALTER TABLE public.conversations
  DROP CONSTRAINT conversations_contact_id_fkey,
  ADD CONSTRAINT conversations_contact_id_fkey
    FOREIGN KEY (contact_id, account_id) REFERENCES public.contacts(id, account_id) ON DELETE CASCADE;

CREATE FUNCTION public.guard_conversation_assignee()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.assigned_agent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.user_id = NEW.assigned_agent_id AND p.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'Conversation assignee must belong to the account' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_conversation_assignee() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER guard_conversation_assignee BEFORE INSERT OR UPDATE OF assigned_agent_id, account_id
  ON public.conversations FOR EACH ROW EXECUTE FUNCTION public.guard_conversation_assignee();

ALTER POLICY contact_tags_modify ON public.contact_tags WITH CHECK (
  EXISTS (SELECT 1 FROM public.contacts c JOIN public.tags t ON t.account_id = c.account_id
    WHERE c.id = contact_tags.contact_id AND t.id = contact_tags.tag_id
      AND public.is_account_member(c.account_id, 'agent'))
);
ALTER POLICY contact_custom_values_modify ON public.contact_custom_values WITH CHECK (
  EXISTS (SELECT 1 FROM public.contacts c JOIN public.custom_fields f ON f.account_id = c.account_id
    WHERE c.id = contact_custom_values.contact_id AND f.id = contact_custom_values.custom_field_id
      AND public.is_account_member(c.account_id, 'agent'))
);

NOTIFY pgrst, 'reload schema';
-- Storage objects retain their existing paths. The app signs authorized
-- reads on demand and signs send-time links for the Meta API.
UPDATE storage.buckets SET public = false WHERE id IN ('chat-media', 'flow-media', 'avatars');

CREATE FUNCTION public.can_access_crm_media(bucket TEXT, object_path TEXT, write_access BOOLEAN)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.user_id = auth.uid()
      AND public.is_account_member(p.account_id, CASE WHEN write_access AND bucket <> 'avatars'
        THEN 'agent'::public.account_role_enum ELSE 'viewer'::public.account_role_enum END)
      AND CASE bucket
        WHEN 'avatars' THEN CASE WHEN write_access THEN split_part(object_path, '/', 1) = p.user_id::text
          ELSE EXISTS (SELECT 1 FROM public.profiles teammate WHERE teammate.account_id = p.account_id
            AND teammate.user_id::text = split_part(object_path, '/', 1)) END
        WHEN 'flow-media' THEN split_part(object_path, '/', 1) IN ('account-' || p.account_id::text, p.user_id::text)
        WHEN 'chat-media' THEN split_part(object_path, '/', 1) = 'account-' || p.account_id::text
        ELSE false
      END
  );
$$;
REVOKE ALL ON FUNCTION public.can_access_crm_media(TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.can_access_crm_media(TEXT, TEXT, BOOLEAN) TO authenticated;

DROP POLICY IF EXISTS "Avatars are publicly readable" ON storage.objects;
DROP POLICY IF EXISTS "Flow media is publicly readable" ON storage.objects;
DROP POLICY IF EXISTS "Chat media is publicly readable" ON storage.objects;
CREATE POLICY crm_teammates_read_avatars ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'avatars' AND public.can_access_crm_media(bucket_id, name, false));
CREATE POLICY crm_active_storage_read ON storage.objects AS RESTRICTIVE FOR SELECT TO authenticated
  USING (bucket_id NOT IN ('chat-media', 'flow-media', 'avatars') OR public.can_access_crm_media(bucket_id, name, false));
CREATE POLICY crm_active_storage_insert ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (bucket_id NOT IN ('chat-media', 'flow-media', 'avatars') OR public.can_access_crm_media(bucket_id, name, true));
CREATE POLICY crm_active_storage_update ON storage.objects AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (bucket_id NOT IN ('chat-media', 'flow-media', 'avatars') OR public.can_access_crm_media(bucket_id, name, true))
  WITH CHECK (bucket_id NOT IN ('chat-media', 'flow-media', 'avatars') OR public.can_access_crm_media(bucket_id, name, true));
CREATE POLICY crm_active_storage_delete ON storage.objects AS RESTRICTIVE FOR DELETE TO authenticated
  USING (bucket_id NOT IN ('chat-media', 'flow-media', 'avatars') OR public.can_access_crm_media(bucket_id, name, true));

-- User-facing configuration reads can only fetch non-secret metadata.
REVOKE ALL ON public.whatsapp_config, public.ai_configs, public.webhook_endpoints FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, account_id, user_id, phone_number_id, waba_id, status, registered_at,
  connected_at, subscribed_apps_at, last_registration_error, mirror_inbound_media, created_at, updated_at)
  ON public.whatsapp_config TO authenticated;
GRANT UPDATE (mirror_inbound_media) ON public.whatsapp_config TO authenticated;
