-- Ubuntu Pay: jobs and stages linked to Escrow.com transactions (one transaction per stage).
-- Run this once in Supabase: SQL Editor -> New query -> paste -> Run.
-- Row level security is on with no policies, so only the Edge Function (service role) can read or write.

create table if not exists public.jobs (
  id             text primary key,            -- the job id from the Ubuntu Pay app
  title          text not null,
  client_email   text not null,               -- the homeowner: the buyer on Escrow.com
  provider_email text not null,               -- the contractor: the seller on Escrow.com
  created_at     timestamptz not null default now()
);

create table if not exists public.stages (
  id                    uuid primary key default gen_random_uuid(),
  job_id                text not null references public.jobs(id) on delete cascade,
  n                     int  not null check (n > 0),
  title                 text not null,
  amount_cents          bigint not null check (amount_cents > 0),
  status                text not null default 'unfunded'
                        check (status in ('unfunded','awaiting_funding','funded','review','paid','rejected','cancelled')),
  escrow_transaction_id text unique,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (job_id, n)
);

-- Every webhook Escrow.com sends, kept as it arrived, for checking and for disputes.
create table if not exists public.escrow_events (
  id             bigint generated always as identity primary key,
  received_at    timestamptz not null default now(),
  transaction_id text,
  event          text,
  payload        jsonb
);
create index if not exists escrow_events_tx on public.escrow_events (transaction_id);

alter table public.jobs          enable row level security;
alter table public.stages        enable row level security;
alter table public.escrow_events enable row level security;
