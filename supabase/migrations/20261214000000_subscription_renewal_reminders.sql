-- Track outbound trial-expiry and subscription renewal reminders (Email + WhatsApp)
-- so daily cron runs and retries never send duplicate messages.

CREATE TABLE IF NOT EXISTS public.subscription_reminder_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES public.subscriptions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  stage text NOT NULL,
  channel text NOT NULL,
  recipient_role text NOT NULL,
  recipient text NOT NULL,
  status text NOT NULL DEFAULT 'claimed',
  provider_ref text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT subscription_reminder_log_unique UNIQUE (subscription_id, stage, channel, recipient_role, recipient)
);

CREATE INDEX IF NOT EXISTS idx_subscription_reminder_log_user_id
  ON public.subscription_reminder_log (user_id, created_at DESC);

ALTER TABLE public.subscription_reminder_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role can manage subscription reminder logs" ON public.subscription_reminder_log;
CREATE POLICY "Service role can manage subscription reminder logs"
  ON public.subscription_reminder_log FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Admins can view subscription reminder logs" ON public.subscription_reminder_log;
CREATE POLICY "Admins can view subscription reminder logs"
  ON public.subscription_reminder_log FOR SELECT
  TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role));

CREATE EXTENSION IF NOT EXISTS pg_net;
CREATE EXTENSION IF NOT EXISTS pg_cron;

CREATE OR REPLACE FUNCTION public.run_subscription_renewal_reminders()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _service_key text;
BEGIN
  SELECT decrypted_secret INTO _service_key
  FROM vault.decrypted_secrets
  WHERE name = 'email_queue_service_role_key'
  LIMIT 1;

  IF _service_key IS NULL THEN
    SELECT decrypted_secret INTO _service_key
    FROM vault.decrypted_secrets
    WHERE name = 'service_role_key'
    LIMIT 1;
  END IF;

  IF _service_key IS NULL THEN
    RAISE WARNING 'run_subscription_renewal_reminders: service role key not in vault';
    RETURN;
  END IF;

  PERFORM net.http_post(
    url := 'https://magnrdegcegxdtgapyez.supabase.co/functions/v1/subscription-renewal-reminders',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Lovable-Context', 'cron',
      'Authorization', 'Bearer ' || _service_key
    ),
    body := '{"triggeredBy":"cron"}'::jsonb
  );
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'run_subscription_renewal_reminders failed: %', SQLERRM;
END;
$$;

-- Schedule daily at 04:30 UTC (10:00 AM IST)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'subscription-renewal-reminders-daily') THEN
    PERFORM cron.unschedule('subscription-renewal-reminders-daily');
  END IF;

  PERFORM cron.schedule(
    'subscription-renewal-reminders-daily',
    '30 4 * * *',
    $$SELECT public.run_subscription_renewal_reminders();$$
  );
END $$;
