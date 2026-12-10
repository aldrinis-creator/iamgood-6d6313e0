-- Thyrocare catalogue (tests, packages, offers), synced from their Catalog API by the thyrocare-health function.
-- Server-side only: RLS on and no browser grants, because notational_incentive is a confidential commercial value.
-- The function returns only customer-safe fields.

CREATE TABLE IF NOT EXISTS public.thyrocare_lab_catalog (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_item_id      text NOT NULL,                 -- Thyrocare SKU "id": passed as-is to slots / cart / create order
  sku_type              text NOT NULL CHECK (sku_type IN ('PSKU', 'SSKU', 'OFFER', 'OSKU')),
  name                  text NOT NULL,
  aliases               text[] NOT NULL DEFAULT '{}',
  no_of_tests           integer,
  tests_included        jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{ name, code, groupName }]
  currency              text NOT NULL DEFAULT 'INR',
  mrp                   numeric(10, 2),                -- rate.listingPrice
  selling_price         numeric(10, 2),                -- rate.sellingPrice: what the customer pays
  discount_percentage   numeric(6, 2),
  notational_incentive  numeric(10, 2),                -- CONFIDENTIAL, never sent to the browser
  beneficiaries_min     integer,
  beneficiaries_multiple integer,
  beneficiaries_max     integer,
  can_add_post_order    boolean,
  is_fasting_required   boolean,
  is_home_collectible   boolean,
  is_postpaid           boolean,
  genders               text[],                        -- MALE / FEMALE the SKU is offered for; NULL = unknown (no restriction)
  is_featured           boolean NOT NULL DEFAULT false, -- set by us; never overwritten by the sync
  sort_order            integer NOT NULL DEFAULT 1000,  -- set by us; never overwritten by the sync
  is_active             boolean NOT NULL DEFAULT true,  -- false once Thyrocare stops listing it
  synced_at             timestamptz NOT NULL DEFAULT now(),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT thyrocare_lab_catalog_item_unique UNIQUE (provider_item_id, sku_type)
);

ALTER TABLE public.thyrocare_lab_catalog ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.thyrocare_lab_catalog FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON public.thyrocare_lab_catalog TO service_role;

CREATE INDEX IF NOT EXISTS idx_thyrocare_lab_catalog_listing
  ON public.thyrocare_lab_catalog (is_featured DESC, sort_order ASC, name ASC)
  WHERE is_active = true;

COMMENT ON TABLE public.thyrocare_lab_catalog IS
  'Thyrocare catalogue synced from the partner Catalog API. Server-side only.';
COMMENT ON COLUMN public.thyrocare_lab_catalog.notational_incentive IS
  'Confidential partner commercial value; do not expose through the API or customer UI.';