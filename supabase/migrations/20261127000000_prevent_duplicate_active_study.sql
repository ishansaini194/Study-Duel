-- Keep each user's active study state unique, including across browser tabs.
-- Resolve any existing duplicates before applying this migration.
create unique index if not exists study_sessions_one_active_per_user
    on public.study_sessions (user_id)
    where status in ('running', 'paused');

create unique index if not exists study_intervals_one_open_per_user
    on public.study_intervals (user_id)
    where ended_at is null;

-- Give all devices a shared clock reference and timestamp new timer transitions
-- close to the database clock rather than each phone's wall clock.
create or replace function public.study_duel_server_now()
returns timestamptz
language sql
stable
set search_path = ''
as $$
    select pg_catalog.now();
$$;

revoke all on function public.study_duel_server_now() from public, anon;
grant execute on function public.study_duel_server_now() to authenticated;

-- Ensure Supabase Realtime publishes the state transitions the app listens for.
do $$
begin
    if not exists (select 1 from pg_catalog.pg_publication where pubname = 'supabase_realtime') then
        raise exception 'Supabase Realtime publication was not found';
    end if;

    if not exists (
        select 1 from pg_catalog.pg_publication_tables
        where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'study_sessions'
    ) then
        execute 'alter publication supabase_realtime add table public.study_sessions';
    end if;
    if not exists (
        select 1 from pg_catalog.pg_publication_tables
        where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'study_intervals'
    ) then
        execute 'alter publication supabase_realtime add table public.study_intervals';
    end if;
end;
$$;
