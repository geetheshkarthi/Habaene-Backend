-- Homepage "From the studio" notebook, reels and community poll config (JSON),
-- plus one-vote-per-user poll storage.
ALTER TABLE public.cms_homepage
  ADD COLUMN IF NOT EXISTS studio jsonb;

CREATE TABLE IF NOT EXISTS public.poll_votes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE,
  option_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.poll_votes ENABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';
