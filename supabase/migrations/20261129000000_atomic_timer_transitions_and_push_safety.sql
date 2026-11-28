-- Timer writes must cross the database as one transaction. The functions use
-- the caller's auth.uid(), lock the session row, and use the database clock.
create or replace function public.study_duel_start_session()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_user_id uuid := auth.uid();
    v_started_at timestamptz;
    v_session_id uuid;
begin
    if v_user_id is null then
        raise exception using errcode = '28000', message = 'Sign in before starting a study timer.';
    end if;
    if not exists (
        select 1 from public.duel_members as m where m.user_id = v_user_id
    ) then
        raise exception using errcode = '42501', message = 'This account is not a Study Duel member.';
    end if;

    v_started_at := pg_catalog.clock_timestamp();
    insert into public.study_sessions (user_id, status, started_at)
    values (v_user_id, 'running', v_started_at)
    returning id into v_session_id;

    insert into public.study_intervals (session_id, user_id, started_at)
    values (v_session_id, v_user_id, v_started_at);

    return v_session_id;
end;
$$;

create or replace function public.study_duel_pause_session(p_session_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_user_id uuid := auth.uid();
    v_status text;
    v_interval_id uuid;
    v_now timestamptz;
begin
    if v_user_id is null then
        raise exception using errcode = '28000', message = 'Sign in before changing a study timer.';
    end if;
    if not exists (
        select 1 from public.duel_members as m where m.user_id = v_user_id
    ) then
        raise exception using errcode = '42501', message = 'This account is not a Study Duel member.';
    end if;

    select s.status into v_status
    from public.study_sessions as s
    where s.id = p_session_id and s.user_id = v_user_id
    for update;
    if not found or v_status <> 'running' then
        raise exception using errcode = '55000', message = 'This study session is no longer running. Refresh and try again.';
    end if;

    select i.id into v_interval_id
    from public.study_intervals as i
    where i.session_id = p_session_id
      and i.user_id = v_user_id
      and i.ended_at is null
    for update;
    if not found then
        raise exception using errcode = '55000', message = 'The running session has no open timer interval. Refresh before trying again.';
    end if;

    v_now := pg_catalog.clock_timestamp();
    update public.study_sessions
    set status = 'paused'
    where id = p_session_id and user_id = v_user_id;

    update public.study_intervals
    set ended_at = v_now
    where id = v_interval_id and user_id = v_user_id;
end;
$$;

create or replace function public.study_duel_resume_session(p_session_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_user_id uuid := auth.uid();
    v_status text;
    v_now timestamptz;
begin
    if v_user_id is null then
        raise exception using errcode = '28000', message = 'Sign in before changing a study timer.';
    end if;
    if not exists (
        select 1 from public.duel_members as m where m.user_id = v_user_id
    ) then
        raise exception using errcode = '42501', message = 'This account is not a Study Duel member.';
    end if;

    select s.status into v_status
    from public.study_sessions as s
    where s.id = p_session_id and s.user_id = v_user_id
    for update;
    if not found or v_status <> 'paused' then
        raise exception using errcode = '55000', message = 'This study session is no longer paused. Refresh and try again.';
    end if;
    if exists (
        select 1 from public.study_intervals as i
        where i.session_id = p_session_id and i.user_id = v_user_id and i.ended_at is null
    ) then
        raise exception using errcode = '55000', message = 'This session already has an open timer interval. Refresh before trying again.';
    end if;

    v_now := pg_catalog.clock_timestamp();
    update public.study_sessions
    set status = 'running'
    where id = p_session_id and user_id = v_user_id;

    insert into public.study_intervals (session_id, user_id, started_at)
    values (p_session_id, v_user_id, v_now);
end;
$$;

create or replace function public.study_duel_stop_session(p_session_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_user_id uuid := auth.uid();
    v_status text;
    v_interval_id uuid;
    v_now timestamptz;
begin
    if v_user_id is null then
        raise exception using errcode = '28000', message = 'Sign in before changing a study timer.';
    end if;
    if not exists (
        select 1 from public.duel_members as m where m.user_id = v_user_id
    ) then
        raise exception using errcode = '42501', message = 'This account is not a Study Duel member.';
    end if;

    select s.status into v_status
    from public.study_sessions as s
    where s.id = p_session_id and s.user_id = v_user_id
    for update;
    if not found or v_status not in ('running', 'paused') then
        raise exception using errcode = '55000', message = 'This study session is already stopped or unavailable. Refresh and try again.';
    end if;

    select i.id into v_interval_id
    from public.study_intervals as i
    where i.session_id = p_session_id
      and i.user_id = v_user_id
      and i.ended_at is null
    for update;
    if v_status = 'running' and v_interval_id is null then
        raise exception using errcode = '55000', message = 'The running session has no open timer interval. Refresh before stopping it.';
    end if;

    v_now := pg_catalog.clock_timestamp();
    update public.study_sessions
    set status = 'completed', ended_at = v_now
    where id = p_session_id and user_id = v_user_id;

    if v_interval_id is not null then
        update public.study_intervals
        set ended_at = v_now
        where id = v_interval_id and user_id = v_user_id;
    end if;
end;
$$;

revoke all on function public.study_duel_start_session() from public, anon, authenticated;
revoke all on function public.study_duel_pause_session(uuid) from public, anon, authenticated;
revoke all on function public.study_duel_resume_session(uuid) from public, anon, authenticated;
revoke all on function public.study_duel_stop_session(uuid) from public, anon, authenticated;
grant execute on function public.study_duel_start_session() to authenticated;
grant execute on function public.study_duel_pause_session(uuid) to authenticated;
grant execute on function public.study_duel_resume_session(uuid) to authenticated;
grant execute on function public.study_duel_stop_session(uuid) to authenticated;

-- All browser timer mutations now go through the authenticated, ownership
-- checked RPC functions above. Preserve existing SELECT grants and service-role
-- access while preventing non-atomic REST writes from authenticated clients.
revoke insert, update, delete on public.study_sessions, public.study_intervals
    from public, anon, authenticated;
revoke insert (created_at, ended_at, id, session_id, started_at, user_id),
       update (created_at, ended_at, id, session_id, started_at, user_id)
    on public.study_intervals
    from public, anon, authenticated;
revoke insert (created_at, ended_at, id, started_at, status, user_id),
       update (created_at, ended_at, id, started_at, status, user_id)
    on public.study_sessions
    from public, anon, authenticated;
grant insert, update, delete on public.study_sessions, public.study_intervals to service_role;

-- A push event is emitted only when the configured duel has exactly two
-- distinct members. This replaces the prior arbitrary "first other member"
-- selection without changing start/pause event semantics.
create or replace function public.enqueue_study_duel_notification()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_status text;
    v_member_count bigint;
    v_actor_name text;
    v_recipient_id uuid;
    v_event_type text;
begin
    if tg_op = 'INSERT' then
        if new.ended_at is not null then
            return new;
        end if;
        v_event_type := 'started';
    elsif tg_op = 'UPDATE' then
        if old.ended_at is not null or new.ended_at is null then
            return new;
        end if;
    else
        return new;
    end if;

    select s.status into v_status
    from public.study_sessions as s
    where s.id = new.session_id and s.user_id = new.user_id;

    if tg_op = 'INSERT' then
        if v_status is distinct from 'running' then
            return new;
        end if;
    else
        -- Stops close intervals too, but only a paused transition notifies.
        if v_status is distinct from 'paused' then
            return new;
        end if;
        v_event_type := 'paused';
    end if;

    select pg_catalog.count(*) into v_member_count
    from public.duel_members as m;
    if v_member_count <> 2 then
        raise warning 'Skipping Study Duel notification: expected exactly two duel members, found %', v_member_count;
        return new;
    end if;

    select m.display_name into v_actor_name
    from public.duel_members as m
    where m.user_id = new.user_id;
    if v_actor_name is null then
        return new;
    end if;

    select m.user_id into v_recipient_id
    from public.duel_members as m
    where m.user_id <> new.user_id;
    if v_recipient_id is null then
        return new;
    end if;

    insert into public.study_duel_notification_events (
        session_id, actor_id, recipient_id, actor_name, event_type
    ) values (
        new.session_id, new.user_id, v_recipient_id, v_actor_name, v_event_type
    );

    return new;
end;
$$;

revoke all on function public.enqueue_study_duel_notification() from public, anon, authenticated;
