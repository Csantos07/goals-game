-- Track the planner's presentation category separately from who assigns the goal.
-- A player's own challenge is self-assigned and becomes a regular My Goals item
-- once the plan starts, while remaining in Challenges during planning.
alter table public.weekly_plan_entries
  add column if not exists draft_category text not null default 'self';

update public.weekly_plan_entries
set draft_category = case
  when entry_type = 'draft' and player_id is distinct from assigned_by then 'challenge'
  else 'self'
end;

alter table public.weekly_plan_entries
  drop constraint if exists weekly_plan_entries_draft_category_check;
alter table public.weekly_plan_entries
  add constraint weekly_plan_entries_draft_category_check
  check (draft_category in ('self', 'challenge'));

grant update (draft_category) on public.weekly_plan_entries to authenticated;
