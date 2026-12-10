-- lab_orders becomes multi-provider. Existing rows are Orange Health ('orange' default); their orange_order_id /
-- city_request_id columns are untouched.
ALTER TABLE public.lab_orders
  ADD COLUMN IF NOT EXISTS provider          text  NOT NULL DEFAULT 'orange',
  ADD COLUMN IF NOT EXISTS provider_order_id text,                       -- e.g. Thyrocare orderNo ("VL...")
  ADD COLUMN IF NOT EXISTS provider_ref      text,                       -- our idempotency reference sent to the provider
  ADD COLUMN IF NOT EXISTS patients          jsonb NOT NULL DEFAULT '[]'::jsonb;  -- [{ name, age, age_type, gender }]

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lab_orders_provider_check') THEN
    ALTER TABLE public.lab_orders
      ADD CONSTRAINT lab_orders_provider_check CHECK (provider IN ('orange', 'thyrocare'));
  END IF;
END $$;

-- One row per provider order, and one booking per idempotency reference (double-tap / retry safe).
CREATE UNIQUE INDEX IF NOT EXISTS uq_lab_orders_provider_order
  ON public.lab_orders (provider, provider_order_id) WHERE provider_order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_lab_orders_provider_ref
  ON public.lab_orders (provider, provider_ref) WHERE provider_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_lab_orders_user_provider
  ON public.lab_orders (user_id, provider, created_at DESC);