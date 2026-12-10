-- Server-side cache for the Thyrocare JWT (3h sandbox / 24h prod). Service role only: RLS on, no policies.
CREATE TABLE IF NOT EXISTS public.thyrocare_auth_tokens (
  env_key    text PRIMARY KEY,           -- API host, so sandbox and prod never share a token
  token      text NOT NULL,
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.thyrocare_auth_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.thyrocare_auth_tokens FROM anon, authenticated;