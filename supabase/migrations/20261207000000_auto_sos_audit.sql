CREATE TABLE IF NOT EXISTS public.auto_sos_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  check_in_id uuid,
  user_id uuid,
  decision text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.auto_sos_audit ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS auto_sos_audit_created_at_idx ON public.auto_sos_audit (created_at DESC);
CREATE INDEX IF NOT EXISTS auto_sos_audit_user_idx ON public.auto_sos_audit (user_id, created_at DESC);
