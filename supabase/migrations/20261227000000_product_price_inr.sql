-- Optional fixed price in rupees for customers in India. Empty = the euro price converted at the day's rate.
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS price_inr numeric;
NOTIFY pgrst, 'reload schema';
