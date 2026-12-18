CREATE TABLE IF NOT EXISTS public.passport_stamps (
  user_id uuid NOT NULL,
  stamp_id text NOT NULL,
  earned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, stamp_id)
);
ALTER TABLE public.passport_stamps ENABLE ROW LEVEL SECURITY;
NOTIFY pgrst, 'reload schema';
