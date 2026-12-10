-- Server-side cache of Thyrocare's serviceable pincodes (their API is rate-limited: 429 "try after 5 minutes",
-- and recommends caching for 24h). Service role only: RLS on, no policies.
CREATE TABLE IF NOT EXISTS public.thyrocare_serviceable_pincodes (
  pincode      text PRIMARY KEY,
  city         text,
  state        text,
  refreshed_at timestamptz NOT NULL DEFAULT now()
);

-- One row per cache: when it expires, and a short-lived lock so only one request refreshes it at a time.
CREATE TABLE IF NOT EXISTS public.thyrocare_cache_meta (
  cache_key    text PRIMARY KEY,
  expires_at   timestamptz NOT NULL,
  locked_until timestamptz
);

ALTER TABLE public.thyrocare_serviceable_pincodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.thyrocare_cache_meta ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.thyrocare_serviceable_pincodes FROM anon, authenticated;
REVOKE ALL ON public.thyrocare_cache_meta FROM anon, authenticated;