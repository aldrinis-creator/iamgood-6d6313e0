-- Duplicate-delivery guard and audit trail for Thyrocare webhooks. Holds NO payload (it contains personal and health
-- data): only the order number, the event name and when it arrived. Service role only: RLS on, no policies.
CREATE TABLE IF NOT EXISTS public.thyrocare_webhook_events (
  dedupe_key  text PRIMARY KEY,            -- "{orderId}|{event}|{Thyrocare timestamp}"
  order_no    text NOT NULL,
  event       text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.thyrocare_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.thyrocare_webhook_events FROM anon, authenticated;

CREATE INDEX IF NOT EXISTS idx_thyrocare_webhook_events_received
  ON public.thyrocare_webhook_events (received_at);