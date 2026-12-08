CREATE OR REPLACE FUNCTION public.resolve_missed_checkin_sos(p_check_in_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  ci public.check_ins%ROWTYPE;
  ev record;
  ward_name text;
  recovered_at timestamptz;
  resolved_count integer := 0;
BEGIN
  SELECT * INTO ci FROM public.check_ins WHERE id = p_check_in_id;
  IF NOT FOUND OR ci.status NOT IN ('responded', 'late') THEN
    RETURN 0;
  END IF;
  recovered_at := COALESCE(ci.responded_at, now());
  SELECT COALESCE(NULLIF(full_name, ''), 'Your ward') INTO ward_name
  FROM public.profiles WHERE id = ci.user_id;
  ward_name := COALESCE(ward_name, 'Your ward');

  FOR ev IN
    UPDATE public.sos_events
    SET status = 'resolved', resolved_at = now()
    WHERE user_id = ci.user_id
      AND status = 'active'
      AND trigger_type = 'missed_checkin'
      AND created_at <= recovered_at
    RETURNING id
  LOOP
    INSERT INTO public.auto_sos_audit(check_in_id, user_id, decision, reason)
    VALUES (ci.id, ci.user_id, 'auto_resolved', 'ward_checked_in_after_sos; sos_event_id=' || ev.id::text);
    INSERT INTO public.notifications(user_id, guardian_id, type, title, message)
    SELECT DISTINCT ON (g.guardian_user_id)
      g.guardian_user_id, g.id, 'sos_resolved',
      ward_name || ' checked in — SOS resolved',
      ward_name || ' responded after the missed check-in alert. The SOS has been closed automatically.'
    FROM public.guardians g
    WHERE g.user_id = ci.user_id AND g.status = 'accepted'
      AND g.guardian_user_id IS NOT NULL
    ORDER BY g.guardian_user_id, g.id;
    resolved_count := resolved_count + 1;
  END LOOP;
  RETURN resolved_count;
END;
$$;
REVOKE ALL ON FUNCTION public.resolve_missed_checkin_sos(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_missed_checkin_sos(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.check_in_auto_resolve_sos()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.status IN ('responded', 'late') THEN
    PERFORM public.resolve_missed_checkin_sos(NEW.id);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.check_in_auto_resolve_sos() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_in_auto_resolve_sos() TO service_role;

CREATE OR REPLACE TRIGGER trg_check_in_auto_resolve_sos
AFTER INSERT OR UPDATE OF status, responded_at ON public.check_ins
FOR EACH ROW
WHEN (NEW.status IN ('responded', 'late'))
EXECUTE FUNCTION public.check_in_auto_resolve_sos();

-- Regression tests run in a subtransaction and are always rolled back.
-- Insert fixture SOS as resolved, then update to active: the insert dispatch
-- trigger never queues an external request. No live rows survive these tests.
DO $$
DECLARE
  uid uuid;
  ci_id uuid := gen_random_uuid();
  auto_id uuid := gen_random_uuid();
  manual_id uuid := gen_random_uuid();
  fall_id uuid := gen_random_uuid();
  future_id uuid := gen_random_uuid();
  stamp timestamptz := now();
  audit_count integer;
  insert_ci_id uuid := gen_random_uuid();
  insert_auto_id uuid := gen_random_uuid();
BEGIN
  SELECT p.id INTO uid FROM public.profiles p
  WHERE EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p.id) LIMIT 1;
  IF uid IS NULL THEN RAISE EXCEPTION 'SOS recovery regression test needs an existing ward'; END IF;
  BEGIN
    INSERT INTO public.sos_events(id, user_id, trigger_type, status, created_at)
    VALUES (auto_id, uid, 'missed_checkin', 'resolved', stamp - interval '1 minute'),
           (manual_id, uid, 'manual', 'resolved', stamp - interval '1 minute'),
           (fall_id, uid, 'fall_detection', 'resolved', stamp - interval '1 minute'),
           (future_id, uid, 'missed_checkin', 'resolved', stamp + interval '1 minute');
    UPDATE public.sos_events SET status = 'active'
    WHERE id IN (auto_id, manual_id, fall_id, future_id);
    INSERT INTO public.check_ins(id, user_id, scheduled_at, status)
    VALUES (ci_id, uid, stamp - interval '100 years', 'pending');
    IF (SELECT status FROM public.sos_events WHERE id = auto_id) <> 'active' THEN
      RAISE EXCEPTION 'Pending check-in incorrectly resolved an SOS';
    END IF;
    UPDATE public.check_ins SET status = 'responded', responded_at = stamp WHERE id = ci_id;
    IF NOT EXISTS (SELECT 1 FROM public.sos_events WHERE id = auto_id AND status = 'resolved' AND resolved_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Responded update did not resolve missed-check-in SOS';
    END IF;
    IF EXISTS (SELECT 1 FROM public.sos_events WHERE id IN (manual_id, fall_id, future_id) AND status <> 'active') THEN
      RAISE EXCEPTION 'Manual, fall or newer SOS incorrectly resolved';
    END IF;
    SELECT count(*) INTO audit_count FROM public.auto_sos_audit
    WHERE check_in_id = ci_id AND decision = 'auto_resolved' AND reason = 'ward_checked_in_after_sos; sos_event_id=' || auto_id::text;
    IF audit_count <> 1 THEN RAISE EXCEPTION 'Missing linked recovery audit'; END IF;
    IF public.resolve_missed_checkin_sos(ci_id) <> 0 THEN RAISE EXCEPTION 'Repeated recovery not idempotent'; END IF;
    IF (SELECT count(*) FROM public.auto_sos_audit WHERE check_in_id = ci_id AND reason = 'ward_checked_in_after_sos; sos_event_id=' || auto_id::text) <> 1 THEN
      RAISE EXCEPTION 'Repeated recovery duplicated audit';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.guardians g WHERE g.user_id = uid AND g.status = 'accepted' AND g.guardian_user_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.notifications n WHERE n.user_id = g.guardian_user_id AND n.type = 'sos_resolved' AND n.created_at = now())
    ) THEN RAISE EXCEPTION 'Accepted guardian missing all-clear'; END IF;
    INSERT INTO public.sos_events(id, user_id, trigger_type, status, created_at)
    VALUES (insert_auto_id, uid, 'missed_checkin', 'resolved', stamp - interval '1 minute');
    UPDATE public.sos_events SET status = 'active' WHERE id = insert_auto_id;
    INSERT INTO public.check_ins(id, user_id, scheduled_at, status, responded_at)
    VALUES (insert_ci_id, uid, stamp - interval '101 years', 'responded', stamp);
    IF (SELECT status FROM public.sos_events WHERE id = insert_auto_id) <> 'resolved' THEN
      RAISE EXCEPTION 'Responded insert did not resolve missed-check-in SOS';
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'ZT001', MESSAGE = 'Rollback successful SOS recovery regression fixtures';
  EXCEPTION WHEN SQLSTATE 'ZT001' THEN
    RAISE NOTICE 'SOS recovery regression tests passed; all fixtures rolled back';
  END;
END;
$$;