-- Passport stamps (safe to run again if already created)
CREATE TABLE IF NOT EXISTS public.passport_stamps (
  user_id uuid NOT NULL,
  stamp_id text NOT NULL,
  earned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, stamp_id)
);
ALTER TABLE public.passport_stamps ENABLE ROW LEVEL SECURITY;

-- One permanent Movement Passport number per customer account
CREATE TABLE IF NOT EXISTS public.passport_members (
  user_id uuid PRIMARY KEY,
  member_number text NOT NULL UNIQUE,
  issued_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.passport_members ENABLE ROW LEVEL SECURITY;

-- What the shopper was actually charged (orders.total stays in EUR)
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS charge_currency text;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS charge_total numeric;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS fx_rate numeric;

NOTIFY pgrst, 'reload schema';
