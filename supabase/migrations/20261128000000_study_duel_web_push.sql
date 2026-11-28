-- Per-device Web Push subscriptions. A user can manage only their own devices.
create table public.study_duel_push_subscriptions (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    endpoint text not null unique,
    p256dh text not null,
    auth_key text not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

create index study_duel_push_subscriptions_user_idx
    on public.study_duel_push_subscriptions (user_id);

alter table public.study_duel_push_subscriptions enable row level security;
revoke all on public.study_duel_push_subscriptions from public, anon;
grant select, insert, update, delete on public.study_duel_push_subscriptions to authenticated;
grant select, delete on public.study_duel_push_subscriptions to service_role;

create policy "Users manage their own push subscriptions"
    on public.study_duel_push_subscriptions
    for all to authenticated
    using (user_id = (select auth.uid()))
    with check (user_id = (select auth.uid()));

create table public.study_duel_notification_events (
    id uuid primary key default gen_random_uuid(),
    session_id uuid not null references public.study_sessions(id) on delete cascade,
    actor_id uuid not null references auth.users(id) on delete cascade,
    recipient_id uuid not null references auth.users(id) on delete cascade,
    actor_name text not null,
    event_type text not null check (event_type in ('started', 'paused')),
    created_at timestamptz not null default now()
);

alter table public.study_duel_notification_events enable row level security;
revoke all on public.study_duel_notification_events from public, anon, authenticated;
grant all on public.study_duel_notification_events to service_role;

create table public.study_duel_push_deliveries (
    event_id uuid not null references public.study_duel_notification_events(id) on delete cascade,
    subscription_id uuid not null references public.study_duel_push_subscriptions(id) on delete cascade,
    status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed', 'gone')),
    attempts integer not null default 0,
    updated_at timestamptz not null default now(),
    sent_at timestamptz,
    last_error text,
    primary key (event_id, subscription_id)
);

alter table public.study_duel_push_deliveries enable row level security;
revoke all on public.study_duel_push_deliveries from public, anon, authenticated;
grant all on public.study_duel_push_deliveries to service_role;

-- An interval transition, rather than a session-row update, represents a timer
-- actually starting or pausing. This avoids a false "started" alert if creating
-- the first interval fails after the session row was inserted.
create or replace function public.enqueue_study_duel_notification()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_status text;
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
        -- An interval closes on both pause and stop; only a paused session is a
        -- notification-worthy transition.
        if v_status is distinct from 'paused' then
            return new;
        end if;
        v_event_type := 'paused';
    end if;

    select m.display_name into v_actor_name
    from public.duel_members as m
    where m.user_id = new.user_id;
    if v_actor_name is null then
        return new;
    end if;

    select m.user_id into v_recipient_id
    from public.duel_members as m
    where m.user_id <> new.user_id
    order by m.joined_at
    limit 1;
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
create trigger study_duel_interval_notification
    after insert or update of ended_at on public.study_intervals
    for each row execute function public.enqueue_study_duel_notification();

-- Dispatch event rows asynchronously without embedding the webhook secret or
-- publishable key in the trigger definition. Store these three values in Vault:
-- study_duel_push_function_url, study_duel_push_publishable_key,
-- study_duel_push_webhook_secret.
create or replace function public.dispatch_study_duel_notification()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    perform net.http_post(
        url := (
            select v.decrypted_secret
            from vault.decrypted_secrets as v
            where v.name = 'study_duel_push_function_url'
        ),
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'apikey', (
                select v.decrypted_secret
                from vault.decrypted_secrets as v
                where v.name = 'study_duel_push_publishable_key'
            ),
            'x-study-duel-webhook-secret', (
                select v.decrypted_secret
                from vault.decrypted_secrets as v
                where v.name = 'study_duel_push_webhook_secret'
            )
        ),
        body := jsonb_build_object(
            'type', 'INSERT',
            'schema', tg_table_schema,
            'table', tg_table_name,
            'record', to_jsonb(new)
        ),
        timeout_milliseconds := 10000
    );
    return new;
exception when others then
    -- Push setup or delivery must never roll back the timer state transition.
    raise warning 'Could not enqueue Study Duel push webhook: %', sqlerrm;
    return new;
end;
$$;

revoke all on function public.dispatch_study_duel_notification() from public, anon, authenticated;
create trigger study_duel_notification_webhook
    after insert on public.study_duel_notification_events
    for each row execute function public.dispatch_study_duel_notification();

-- Atomically claim a per-device delivery so concurrent/replayed webhooks don't
-- send the same event twice. Stale claims can be retried after five minutes.
create or replace function public.claim_study_duel_push_delivery(
    p_event_id uuid,
    p_subscription_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_claimed boolean := false;
begin
    insert into public.study_duel_push_deliveries (event_id, subscription_id)
    values (p_event_id, p_subscription_id)
    on conflict (event_id, subscription_id) do nothing;

    update public.study_duel_push_deliveries
    set status = 'sending', attempts = attempts + 1, updated_at = pg_catalog.now(), last_error = null
    where event_id = p_event_id
      and subscription_id = p_subscription_id
      and (
          status in ('pending', 'failed')
          or (status = 'sending' and updated_at < pg_catalog.now() - interval '5 minutes')
      )
    returning true into v_claimed;

    return coalesce(v_claimed, false);
end;
$$;

revoke all on function public.claim_study_duel_push_delivery(uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_study_duel_push_delivery(uuid, uuid) to service_role;
