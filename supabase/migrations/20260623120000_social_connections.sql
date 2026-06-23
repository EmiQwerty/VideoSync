-- OAuth connections are managed exclusively by Edge Functions using the
-- service-role key. Tokens are encrypted before they reach Postgres.

create table if not exists public.social_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  platform text not null check (platform in ('youtube', 'instagram', 'tiktok')),
  external_user_id text,
  account_name text,
  token_payload text not null,
  scopes text[] not null default '{}',
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, platform)
);

create table if not exists public.oauth_states (
  state_hash text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  platform text not null check (platform in ('youtube', 'instagram', 'tiktok')),
  code_verifier text,
  return_url text,
  expires_at timestamptz not null default now() + interval '10 minutes',
  created_at timestamptz not null default now()
);

create index if not exists social_connections_user_idx
  on public.social_connections (user_id);

create index if not exists oauth_states_expiry_idx
  on public.oauth_states (expires_at);

drop trigger if exists social_connections_set_updated_at
  on public.social_connections;
create trigger social_connections_set_updated_at
before update on public.social_connections
for each row execute function public.set_updated_at();

alter table public.social_connections enable row level security;
alter table public.oauth_states enable row level security;

-- Deliberately no RLS policies and no grants: browsers must never read token
-- payloads or OAuth state rows, even if they belong to the current user.
revoke all on public.social_connections from anon, authenticated;
revoke all on public.oauth_states from anon, authenticated;

