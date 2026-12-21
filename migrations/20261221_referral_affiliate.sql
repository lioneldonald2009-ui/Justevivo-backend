-- JUSTEVIVO: referral and affiliate program
-- Apply once in the Supabase SQL editor before deploying the backend changes.
create table if not exists public.referral_partners (
  user_id uuid primary key references auth.users(id) on delete cascade,
  code text not null unique,
  status text not null default 'active' check (status in ('active','paused','blocked')),
  commission_rate_bps integer not null default 2000 check (commission_rate_bps between 0 and 10000),
  created_at timestamptz not null default now()
);
create table if not exists public.referral_clicks (
  id uuid primary key default gen_random_uuid(),
  partner_user_id uuid not null references public.referral_partners(user_id) on delete cascade,
  code text not null,
  created_at timestamptz not null default now()
);
create index if not exists referral_clicks_partner_created_idx on public.referral_clicks(partner_user_id, created_at desc);
create table if not exists public.referrals (
  id uuid primary key default gen_random_uuid(),
  partner_user_id uuid not null references public.referral_partners(user_id) on delete restrict,
  referred_user_id uuid not null unique references auth.users(id) on delete cascade,
  code text not null,
  status text not null default 'registered' check (status in ('registered','converted','cancelled')),
  created_at timestamptz not null default now(),
  converted_at timestamptz
);
create index if not exists referrals_partner_created_idx on public.referrals(partner_user_id, created_at desc);
create table if not exists public.referral_commissions (
  id uuid primary key default gen_random_uuid(),
  referral_id uuid not null references public.referrals(id) on delete restrict,
  partner_user_id uuid not null references public.referral_partners(user_id) on delete restrict,
  referred_user_id uuid not null references auth.users(id) on delete restrict,
  payment_reference text not null unique,
  plan text not null,
  amount_xof bigint not null check (amount_xof > 0),
  rate_bps integer not null check (rate_bps between 0 and 10000),
  commission_xof bigint not null check (commission_xof >= 0),
  status text not null default 'pending' check (status in ('pending','approved','paid','cancelled')),
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
create index if not exists referral_commissions_partner_created_idx on public.referral_commissions(partner_user_id, created_at desc);

alter table public.referral_partners enable row level security;
alter table public.referral_clicks enable row level security;
alter table public.referrals enable row level security;
alter table public.referral_commissions enable row level security;

-- All writes and reads are server-side using the service role. No browser role receives table access.
revoke all on public.referral_partners from anon, authenticated;
revoke all on public.referral_clicks from anon, authenticated;
revoke all on public.referrals from anon, authenticated;
revoke all on public.referral_commissions from anon, authenticated;
grant all on public.referral_partners to service_role;
grant all on public.referral_clicks to service_role;
grant all on public.referrals to service_role;
grant all on public.referral_commissions to service_role;
