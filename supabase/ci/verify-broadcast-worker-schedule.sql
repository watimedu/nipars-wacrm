-- Supabase CLI prepares this file as a single statement. The exception
-- handler rolls back the test fixtures without hiding assertion failures.
DO $$
DECLARE
  owner_id UUID := gen_random_uuid();
  college_id UUID;
  campaign_id UUID;
  contact_id UUID;
  now_at TIMESTAMPTZ := statement_timestamp();
  due_at TIMESTAMPTZ;
  plan JSONB;
BEGIN
  INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data)
  VALUES (owner_id, 'worker-schedule@test.local', 'authenticated', 'authenticated',
    '{"platform_created":"true","college_name":"Worker Schedule"}', '{}');
  SELECT p.account_id INTO STRICT college_id FROM public.profiles AS p WHERE p.user_id = owner_id;

  due_at := now_at + INTERVAL '2 hours';
  INSERT INTO public.broadcasts (user_id, account_id, name, template_name, status, scheduled_at)
  VALUES (owner_id, college_id, 'Worker schedule', 'test', 'scheduled', due_at)
  RETURNING id INTO campaign_id;
  INSERT INTO public.contacts (user_id, account_id, phone, consent_status, consent_source)
  VALUES (owner_id, college_id, '+923001112233', 'granted', 'test') RETURNING id INTO contact_id;
  INSERT INTO public.broadcast_recipients (broadcast_id, contact_id) VALUES (campaign_id, contact_id);

  plan := public.get_broadcast_worker_plan(2);
  IF (plan->>'nextWorkAt')::TIMESTAMPTZ IS DISTINCT FROM due_at
    OR (plan->>'wakeAt')::TIMESTAMPTZ IS DISTINCT FROM due_at - INTERVAL '30 minutes'
    OR plan->'broadcastIds' IS DISTINCT FROM '[]'::JSONB THEN
    RAISE EXCEPTION 'Future campaign should wake 30 minutes before its due time: %', plan;
  END IF;

  -- Moving an existing campaign earlier is visible immediately. It still cannot send early.
  UPDATE public.broadcasts SET scheduled_at = now_at + INTERVAL '20 minutes' WHERE id = campaign_id;
  plan := public.get_broadcast_worker_plan(2);
  IF (plan->>'wakeAt')::TIMESTAMPTZ IS DISTINCT FROM now_at - INTERVAL '10 minutes'
    OR plan->'broadcastIds' IS DISTINCT FROM '[]'::JSONB THEN
    RAISE EXCEPTION 'Rescheduled campaign should be warming up: %', plan;
  END IF;

  UPDATE public.broadcasts SET scheduled_at = now_at WHERE id = campaign_id;
  plan := public.get_broadcast_worker_plan(2);
  IF plan->'broadcastIds' IS DISTINCT FROM jsonb_build_array(campaign_id) THEN
    RAISE EXCEPTION 'Campaign should be ready once its scheduled time arrives: %', plan;
  END IF;

  UPDATE public.broadcasts SET status = 'sending' WHERE id = campaign_id;
  UPDATE public.broadcast_recipients SET next_attempt_at = now_at + INTERVAL '40 minutes'
  WHERE broadcast_id = campaign_id;
  plan := public.get_broadcast_worker_plan(2);
  IF (plan->>'nextWorkAt')::TIMESTAMPTZ IS DISTINCT FROM now_at + INTERVAL '40 minutes'
    OR plan->'broadcastIds' IS DISTINCT FROM '[]'::JSONB THEN
    RAISE EXCEPTION 'Pending retry should set the next work time: %', plan;
  END IF;

  INSERT INTO public.broadcast_queue_senders (account_id, cooldown_until)
  VALUES (college_id, now_at + INTERVAL '1 hour');
  plan := public.get_broadcast_worker_plan(2);
  IF (plan->>'nextWorkAt')::TIMESTAMPTZ IS DISTINCT FROM now_at + INTERVAL '1 hour' THEN
    RAISE EXCEPTION 'Sender cooldown should defer the retry: %', plan;
  END IF;
  UPDATE public.broadcast_queue_senders SET cooldown_until = NULL WHERE account_id = college_id;
  UPDATE public.broadcast_recipients SET next_attempt_at = NULL WHERE broadcast_id = campaign_id;

  -- Two uses of the same phone occupy one slot until its latest expiry.
  INSERT INTO public.whatsapp_queue_daily_usage (recipient_id, claim_token, account_id, phone, used_at)
  VALUES (gen_random_uuid(), gen_random_uuid(), college_id, '923009998800', now_at - INTERVAL '23 hours'),
    (gen_random_uuid(), gen_random_uuid(), college_id, '923009998800', now_at - INTERVAL '20 hours'),
    (gen_random_uuid(), gen_random_uuid(), college_id, '923009998801', now_at - INTERVAL '22 hours'),
    (gen_random_uuid(), gen_random_uuid(), college_id, '923009998802', now_at - INTERVAL '21 hours');
  plan := public.get_broadcast_worker_plan(2);
  IF (plan->>'nextWorkAt')::TIMESTAMPTZ IS DISTINCT FROM now_at + INTERVAL '3 hours'
    OR plan->'broadcastIds' IS DISTINCT FROM '[]'::JSONB
    OR (plan->'blockedQuotas'->0->>'used')::INTEGER IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'Worker should wait until enough unique recipients expire: %', plan;
  END IF;

  DELETE FROM public.whatsapp_queue_daily_usage WHERE account_id = college_id AND phone <> '923009998800';
  plan := public.get_broadcast_worker_plan(2);
  IF plan->'broadcastIds' IS DISTINCT FROM jsonb_build_array(campaign_id) THEN
    RAISE EXCEPTION 'Worker should see a newly available slot immediately: %', plan;
  END IF;

  UPDATE public.broadcasts SET status = 'paused' WHERE id = campaign_id;
  plan := public.get_broadcast_worker_plan(2);
  IF plan->>'wakeAt' IS NOT NULL OR plan->'broadcastIds' IS DISTINCT FROM '[]'::JSONB THEN
    RAISE EXCEPTION 'Paused campaigns should not wake the queue: %', plan;
  END IF;

  RAISE SQLSTATE 'BW001';
EXCEPTION WHEN SQLSTATE 'BW001' THEN
  NULL;
END $$;
