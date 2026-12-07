CREATE OR REPLACE FUNCTION public.email_queue_wake()
 RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
  -- Delivery is driven by the managed scheduler (process-email-queue-every-minute).
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.email_queue_dispatch()
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
  BEGIN
    PERFORM cron.unschedule('process-email-queue');
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
END;
$function$;

DO $$ BEGIN PERFORM cron.unschedule('process-email-queue'); EXCEPTION WHEN OTHERS THEN NULL; END $$;