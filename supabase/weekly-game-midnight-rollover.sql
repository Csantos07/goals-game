-- Close the previous week and create the new Monday's game at Central midnight.
create extension if not exists pg_cron with schema pg_catalog;

create or replace function public.rollover_weekly_games()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  central_now timestamp := now() at time zone 'America/Chicago';
  central_today date;
  monday_start date;
  prior_start date;
  group_row record;
  new_week_id uuid;
begin
  if extract(hour from central_now) <> 0 or extract(minute from central_now) <> 0 then
    return;
  end if;
  central_today := central_now::date;
  monday_start := central_today - (extract(isodow from central_today)::integer - 1);
  prior_start := monday_start - 7;

  for group_row in
    select w.id as prior_week_id, w.group_id
    from public.weeks w
    where w.starts_on = prior_start and w.status = 'active'
  loop
    insert into public.weeks (group_id, starts_on, ends_on, status)
    values (group_row.group_id, monday_start, monday_start + 6, 'active')
    on conflict (group_id, starts_on) do nothing;

    select id into new_week_id
    from public.weeks
    where group_id = group_row.group_id and starts_on = monday_start and status = 'active';

    if new_week_id is not null and not exists (
      select 1 from public.goals where week_id = new_week_id and archived_at is null
    ) then
      insert into public.goals (week_id, player_id, assigned_by, title, goal_type, points)
      select new_week_id, player_id, assigned_by, title, goal_type, points
      from public.goals
      where week_id = group_row.prior_week_id and archived_at is null
      order by created_at;
    end if;

    update public.weeks
    set status = 'closed', closed_at = coalesce(closed_at, now())
    where id = group_row.prior_week_id and status = 'active';
    new_week_id := null;
  end loop;
end;
$$;

revoke all on function public.rollover_weekly_games() from public, anon, authenticated;

do $$
declare old_job record;
begin
  for old_job in select jobid from cron.job where jobname = 'goals-game-weekly-rollover' loop
    perform cron.unschedule(old_job.jobid);
  end loop;
end;
$$;

-- UTC 05:00 is midnight during daylight time; 06:00 is midnight during standard time.
select cron.schedule(
  'goals-game-weekly-rollover',
  '0 5,6 * * 1',
  'select public.rollover_weekly_games()'
);
