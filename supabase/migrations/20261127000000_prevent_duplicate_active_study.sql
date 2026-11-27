-- Keep each user's active study state unique, including across browser tabs.
-- Resolve any existing duplicates before applying this migration.
create unique index if not exists study_sessions_one_active_per_user
    on public.study_sessions (user_id)
    where status in ('running', 'paused');

create unique index if not exists study_intervals_one_open_per_user
    on public.study_intervals (user_id)
    where ended_at is null;
