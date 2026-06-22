-- VideoSync: bucket, publication jobs, per-platform results and RLS.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'videos',
  'videos',
  true,
  524288000,
  array['video/mp4']
)
on conflict (id) do update
set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

create table if not exists public.publish_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  caption text not null default '' check (char_length(caption) <= 2200),
  video_url text,
  storage_path text,
  platforms text[] not null check (
    cardinality(platforms) > 0
    and platforms <@ array['youtube', 'instagram', 'tiktok']::text[]
  ),
  status text not null default 'draft' check (
    status in ('draft', 'uploading', 'processing', 'completed', 'partial', 'failed')
  ),
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);

create table if not exists public.publish_results (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.publish_jobs(id) on delete cascade,
  platform text not null check (platform in ('youtube', 'instagram', 'tiktok')),
  success boolean not null default false,
  external_id text,
  external_url text,
  status text,
  error_message text,
  created_at timestamptz not null default now(),
  unique (job_id, platform)
);

create index if not exists publish_jobs_user_created_idx
  on public.publish_jobs (user_id, created_at desc);

create index if not exists publish_results_job_idx
  on public.publish_results (job_id);

create or replace function public.set_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists publish_jobs_set_updated_at on public.publish_jobs;
create trigger publish_jobs_set_updated_at
before update on public.publish_jobs
for each row execute function public.set_updated_at();

alter table public.publish_jobs enable row level security;
alter table public.publish_results enable row level security;

drop policy if exists "Users can read own jobs" on public.publish_jobs;
create policy "Users can read own jobs"
on public.publish_jobs for select
to authenticated
using (auth.uid() = user_id);

drop policy if exists "Users can create own jobs" on public.publish_jobs;
create policy "Users can create own jobs"
on public.publish_jobs for insert
to authenticated
with check (auth.uid() = user_id);

drop policy if exists "Users can update own jobs" on public.publish_jobs;
create policy "Users can update own jobs"
on public.publish_jobs for update
to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

drop policy if exists "Users can delete own jobs" on public.publish_jobs;
create policy "Users can delete own jobs"
on public.publish_jobs for delete
to authenticated
using (auth.uid() = user_id);

drop policy if exists "Users can read own results" on public.publish_results;
create policy "Users can read own results"
on public.publish_results for select
to authenticated
using (
  exists (
    select 1
    from public.publish_jobs
    where publish_jobs.id = publish_results.job_id
      and publish_jobs.user_id = auth.uid()
  )
);

drop policy if exists "Users upload videos in own folder" on storage.objects;
create policy "Users upload videos in own folder"
on storage.objects for insert
to authenticated
with check (
  bucket_id = 'videos'
  and (storage.foldername(name))[1] = auth.uid()::text
);

drop policy if exists "Users update videos in own folder" on storage.objects;
create policy "Users update videos in own folder"
on storage.objects for update
to authenticated
using (
  bucket_id = 'videos'
  and owner_id = auth.uid()::text
)
with check (
  bucket_id = 'videos'
  and (storage.foldername(name))[1] = auth.uid()::text
);

drop policy if exists "Users delete videos in own folder" on storage.objects;
create policy "Users delete videos in own folder"
on storage.objects for delete
to authenticated
using (
  bucket_id = 'videos'
  and owner_id = auth.uid()::text
);

grant select, insert, update, delete on public.publish_jobs to authenticated;
grant select on public.publish_results to authenticated;
