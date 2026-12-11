-- Let each player accept and lock only their own selected goals.
-- A suggestion remains unselected until its owner includes it.

create table if not exists public.weekly_plan_locks (
  plan_id uuid not null references public.weekly_plans(id) on delete cascade,
  player_id uuid not null references public.profiles(id) on delete cascade,
  locked_at timestamptz not null default now(),
  primary key (plan_id, player_id)
);

alter table public.weekly_plan_entries
  add column if not exists drafted_by uuid references public.profiles(id) on delete set null;

update public.weekly_plan_entries
set drafted_by = created_by
where entry_type = 'draft' and drafted_by is null;

create or replace function private.set_weekly_plan_drafter()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.entry_type = 'draft' then
    if tg_op = 'INSERT' or old.entry_type <> 'draft' then
      new.drafted_by := (select auth.uid());
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists set_weekly_plan_drafter on public.weekly_plan_entries;
create trigger set_weekly_plan_drafter
before insert or update of entry_type on public.weekly_plan_entries
for each row execute function private.set_weekly_plan_drafter();

revoke all on function private.set_weekly_plan_drafter() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'weekly_plan_locks'
     ) then
    alter publication supabase_realtime add table public.weekly_plan_locks;
  end if;
end;
$$;

alter table public.weekly_plan_locks enable row level security;
grant select, insert on public.weekly_plan_locks to authenticated;

create policy "group members read weekly plan locks"
on public.weekly_plan_locks for select to authenticated
using (exists (
  select 1 from public.weekly_plans p
  where p.id = weekly_plan_locks.plan_id
    and private.is_group_member(p.group_id)
));

create policy "players lock only their own plan goals"
on public.weekly_plan_locks for insert to authenticated
with check (
  player_id = (select auth.uid())
  and exists (
    select 1 from public.weekly_plans p
    where p.id = weekly_plan_locks.plan_id
      and p.status = 'planning'
      and p.starts_on > (now() at time zone 'America/Chicago')::date
      and private.is_group_member(p.group_id)
  )
  and exists (
    select 1 from public.weekly_plan_entries e
    where e.plan_id = weekly_plan_locks.plan_id
      and e.entry_type = 'draft'
      and e.player_id = (select auth.uid())
      and e.is_selected
  )
);

-- Older shared drafts were all selected together. Treat another player's
-- selected draft as a suggestion that needs the owner's explicit acceptance.
update public.weekly_plan_entries
set is_selected = false
where entry_type = 'draft'
  and player_id is distinct from created_by
  and is_selected;

drop policy if exists "planner entries insert only into open future plans"
  on public.weekly_plan_entries;
create policy "planner entries insert only into open future plans"
on public.weekly_plan_entries as restrictive for insert to authenticated
with check (
  exists (
    select 1 from public.weekly_plans p
    where p.id = weekly_plan_entries.plan_id
      and p.status = 'planning'
      and p.starts_on > (now() at time zone 'America/Chicago')::date
  )
  and (weekly_plan_entries.is_selected = false or weekly_plan_entries.player_id = (select auth.uid()))
  and (weekly_plan_entries.player_id is null or not exists (
    select 1 from public.weekly_plan_locks l
    where l.plan_id = weekly_plan_entries.plan_id
      and l.player_id = weekly_plan_entries.player_id
  ))
);

drop policy if exists "planner entries update only in open future plans"
  on public.weekly_plan_entries;
create policy "planner entries update only in open future plans"
on public.weekly_plan_entries as restrictive for update to authenticated
using (
  exists (
    select 1 from public.weekly_plans p
    where p.id = weekly_plan_entries.plan_id
      and p.status = 'planning'
      and p.starts_on > (now() at time zone 'America/Chicago')::date
  )
  and (weekly_plan_entries.player_id is null or not exists (
    select 1 from public.weekly_plan_locks l
    where l.plan_id = weekly_plan_entries.plan_id
      and l.player_id = weekly_plan_entries.player_id
  ))
  and (weekly_plan_entries.player_id = (select auth.uid()) or weekly_plan_entries.is_selected = false)
)
with check (
  exists (
    select 1 from public.weekly_plans p
    where p.id = weekly_plan_entries.plan_id
      and p.status = 'planning'
      and p.starts_on > (now() at time zone 'America/Chicago')::date
  )
  and (weekly_plan_entries.player_id is null or not exists (
    select 1 from public.weekly_plan_locks l
    where l.plan_id = weekly_plan_entries.plan_id
      and l.player_id = weekly_plan_entries.player_id
  ))
  and (weekly_plan_entries.player_id = (select auth.uid()) or weekly_plan_entries.is_selected = false)
);

drop policy if exists "planner entries delete only in open future plans"
  on public.weekly_plan_entries;
create policy "planner entries delete only in open future plans"
on public.weekly_plan_entries as restrictive for delete to authenticated
using (
  exists (
    select 1 from public.weekly_plans p
    where p.id = weekly_plan_entries.plan_id
      and p.status = 'planning'
      and p.starts_on > (now() at time zone 'America/Chicago')::date
  )
  and (weekly_plan_entries.player_id is null or not exists (
    select 1 from public.weekly_plan_locks l
    where l.plan_id = weekly_plan_entries.plan_id
      and l.player_id = weekly_plan_entries.player_id
  ))
);

-- A plan can be finalized only after every group member records their own
-- lock. Keeping this check in a private trigger also protects direct RPC calls.
create or replace function private.require_each_player_lock()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'started' and old.status = 'planning' and exists (
    select 1 from public.group_members gm
    where gm.group_id = new.group_id
      and not exists (
        select 1 from public.weekly_plan_locks l
        where l.plan_id = new.id and l.player_id = gm.profile_id
      )
  ) then
    raise exception 'Each player must lock their own goals before the week can be finalized.';
  end if;
  return new;
end;
$$;

revoke all on function private.require_each_player_lock() from public, anon, authenticated;

drop trigger if exists require_each_player_lock_before_start on public.weekly_plans;
create trigger require_each_player_lock_before_start
before update of status on public.weekly_plans
for each row execute function private.require_each_player_lock();

create or replace function private.clear_weekly_plan_locks_on_unlock()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status = 'started' and new.status = 'planning' then
    delete from public.weekly_plan_locks where plan_id = old.id;
  end if;
  return new;
end;
$$;

drop trigger if exists clear_weekly_plan_locks_after_unlock on public.weekly_plans;
create trigger clear_weekly_plan_locks_after_unlock
after update of status on public.weekly_plans
for each row execute function private.clear_weekly_plan_locks_on_unlock();

revoke all on function private.clear_weekly_plan_locks_on_unlock() from public, anon, authenticated;

-- Unaccepted suggestions become backlog ideas in the next planning round.
create or replace function private.carry_unselected_suggestions_to_backlog()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  next_plan_id uuid;
begin
  if new.status = 'started' and old.status = 'planning' then
    select p.id into next_plan_id
    from public.weekly_plans p
    where p.group_id = new.group_id
      and p.starts_on = new.starts_on + 7;

    if next_plan_id is not null then
      insert into public.weekly_plan_entries (plan_id, title, entry_type, created_by)
      select next_plan_id, source.title, 'idea', coalesce(source.drafted_by, source.created_by)
      from public.weekly_plan_entries source
      where source.plan_id = new.id
        and source.entry_type = 'draft'
        and not source.is_selected
        and not exists (
          select 1 from public.weekly_plan_entries existing
          where existing.plan_id = next_plan_id
            and existing.entry_type = 'idea'
            and existing.title = source.title
            and existing.created_by = source.created_by
        )
      order by source.created_at;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists carry_unselected_suggestions_after_start on public.weekly_plans;
create trigger carry_unselected_suggestions_after_start
after update of status on public.weekly_plans
for each row execute function private.carry_unselected_suggestions_to_backlog();

revoke all on function private.carry_unselected_suggestions_to_backlog() from public, anon, authenticated;
