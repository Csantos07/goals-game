"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createClient } from "@/lib/supabase/client";

type PlannerMember = { id: string; displayName: string };
type PlannerStatus = "planning" | "started";
type Plan = {
  id: string;
  starts_on: string;
  status: PlannerStatus;
  started_week_id: string | null;
};
type PlanEntry = {
  id: string;
  plan_id: string;
  title: string;
  entry_type: "idea" | "draft";
  player_id: string | null;
  assigned_by: string | null;
  goal_type: "oneTime" | "daily" | null;
  points: number | null;
  is_selected: boolean;
  created_by: string;
  drafted_by: string | null;
  updated_at: string;
};

function addDays(value: string, days: number) {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day + days, 12, 0, 0);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")
  ].join("-");
}

function weekLabel(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  const start = new Date(year, month - 1, day, 12, 0, 0);
  const endValue = addDays(value, 6);
  const [endYear, endMonth, endDay] = endValue.split("-").map(Number);
  const end = new Date(endYear, endMonth - 1, endDay, 12, 0, 0);
  const formatter = new Intl.DateTimeFormat("en-US", { month: "short" });
  return start.getMonth() === end.getMonth()
    ? formatter.format(start) + " " + start.getDate() + "–" + end.getDate()
    : formatter.format(start) + " " + start.getDate() + "–" + formatter.format(end) + " " + end.getDate();
}

export default function WeekPlanner({
  groupId,
  currentUserId,
  currentWeekStart,
  initialPlayerId,
  members,
  onClose
}: {
  groupId: string;
  currentUserId: string;
  currentWeekStart: string;
  initialPlayerId: string;
  members: PlannerMember[];
  onClose: () => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const targetWeekStart = useMemo(() => addDays(currentWeekStart, 7), [currentWeekStart]);
  const targetWeekLabel = useMemo(() => weekLabel(targetWeekStart), [targetWeekStart]);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [entries, setEntries] = useState<PlanEntry[]>([]);
  const [idea, setIdea] = useState("");
  const [memberFilter, setMemberFilter] = useState(initialPlayerId);
  const [draftForId, setDraftForId] = useState(initialPlayerId);
  const [expandedDraftIds, setExpandedDraftIds] = useState<string[]>([]);
  const [lockedMemberIds, setLockedMemberIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const lockHoldTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lockHoldTriggered = useRef(false);

  const loadPlan = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const readPlan = async () => supabase
        .from("weekly_plans")
        .select("id, starts_on, status, started_week_id")
        .eq("group_id", groupId)
        .eq("starts_on", targetWeekStart)
        .maybeSingle();

      let result = await readPlan();
      if (result.error) throw result.error;
      let savedPlan = result.data as Plan | null;
      let createdPlan = false;

      if (!savedPlan) {
        const created = await supabase.from("weekly_plans")
          .insert({ group_id: groupId, starts_on: targetWeekStart, created_by: currentUserId })
          .select("id, starts_on, status, started_week_id")
          .single();

        if (created.error?.code === "23505") {
          result = await readPlan();
          if (result.error) throw result.error;
          savedPlan = result.data as Plan | null;
        } else if (created.error) {
          throw created.error;
        } else {
          savedPlan = created.data as Plan;
          createdPlan = true;
        }
      }

      if (!savedPlan) throw new Error("Could not open this week's plan.");
      setPlan(savedPlan);

      const { data: locks, error: locksError } = await supabase.from("weekly_plan_locks")
        .select("player_id").eq("plan_id", savedPlan.id);
      if (locksError) throw locksError;
      setLockedMemberIds((locks ?? []).map(lock => lock.player_id));

      const { data, error: entriesError } = await supabase.from("weekly_plan_entries")
        .select("id, plan_id, title, entry_type, player_id, assigned_by, goal_type, points, is_selected, created_by, drafted_by, updated_at")
        .eq("plan_id", savedPlan.id)
        .order("created_at", { ascending: true });
      if (entriesError) throw entriesError;
      let planEntries = (data ?? []) as PlanEntry[];

      // Start next week's draft list from this week's active goals. Existing
      // drafts are treated as the user's edited plan and are left untouched.
      if (createdPlan && !planEntries.some(entry => entry.entry_type === "draft") && savedPlan.status === "planning") {
        const { data: currentWeek, error: currentWeekError } = await supabase.from("weeks")
          .select("id").eq("group_id", groupId).eq("starts_on", currentWeekStart).maybeSingle();
        if (currentWeekError) throw currentWeekError;
        if (currentWeek) {
          const { data: currentGoals, error: currentGoalsError } = await supabase.from("goals")
            .select("player_id, assigned_by, title, goal_type, points")
            .eq("week_id", currentWeek.id).is("archived_at", null).order("created_at", { ascending: true });
          if (currentGoalsError) throw currentGoalsError;
          if (currentGoals?.length) {
            const { data: carriedDrafts, error: carryError } = await supabase.from("weekly_plan_entries")
              .insert(currentGoals.map(goal => ({
                plan_id: savedPlan.id,
                title: goal.title,
                entry_type: "draft",
                player_id: goal.player_id,
                assigned_by: goal.assigned_by,
                goal_type: goal.goal_type,
                points: goal.points,
                is_selected: goal.player_id === currentUserId,
                created_by: currentUserId
              })))
              .select("id, plan_id, title, entry_type, player_id, assigned_by, goal_type, points, is_selected, created_by, drafted_by, updated_at");
            if (carryError) throw carryError;
            planEntries = [...planEntries, ...((carriedDrafts ?? []) as PlanEntry[])];
          }
        }
      }
      setEntries(planEntries);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load the weekly plan.");
    } finally {
      setLoading(false);
    }
  }, [currentUserId, currentWeekStart, groupId, supabase, targetWeekStart]);

  useEffect(() => { void loadPlan(); }, [loadPlan]);

  useEffect(() => {
    if (!plan?.id) return;
    const channel = supabase.channel("weekly-plan-" + plan.id)
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "weekly_plan_entries",
        filter: "plan_id=eq." + plan.id
      }, () => { void loadPlan(); })
      .on("postgres_changes", {
        event: "UPDATE",
        schema: "public",
        table: "weekly_plans",
        filter: "id=eq." + plan.id
      }, () => { void loadPlan(); })
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "weekly_plan_locks",
        filter: "plan_id=eq." + plan.id
      }, () => { void loadPlan(); })
      .subscribe();

    return () => { void supabase.removeChannel(channel); };
  }, [loadPlan, plan?.id, supabase]);

  useEffect(() => () => {
    if (lockHoldTimer.current) clearTimeout(lockHoldTimer.current);
  }, []);

  async function addIdea(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!plan || plan.status !== "planning" || !idea.trim() || saving) return;
    setSaving(true);
    setError("");
    const { error: insertError } = await supabase.from("weekly_plan_entries").insert({
      plan_id: plan.id,
      title: idea.trim(),
      entry_type: "idea",
      created_by: currentUserId
    });
    if (insertError) setError("Could not add that idea.");
    else {
      setIdea("");
      await loadPlan();
    }
    setSaving(false);
  }

  async function updateEntry(id: string, changes: Partial<PlanEntry>) {
    if (!plan || plan.status !== "planning") return;
    setError("");
    const { error: updateError } = await supabase.from("weekly_plan_entries")
      .update({ ...changes, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("plan_id", plan.id);
    if (updateError) setError("Could not save that change.");
    else await loadPlan();
  }

  async function makeDraft(entry: PlanEntry) {
    if (!members.some(member => member.id === draftForId) || lockedMemberIds.includes(draftForId)) return;
    await updateEntry(entry.id, {
      entry_type: "draft",
      player_id: draftForId,
      assigned_by: draftForId,
      goal_type: "oneTime",
      points: 50,
      is_selected: draftForId === currentUserId
    });
  }

  async function deleteEntry(id: string) {
    if (!plan || plan.status !== "planning") return;
    const { error: deleteError } = await supabase.from("weekly_plan_entries")
      .delete()
      .eq("id", id)
      .eq("plan_id", plan.id);
    if (deleteError) setError("Could not remove that item.");
    else await loadPlan();
  }

  async function lockMyGoals() {
    const mySelectedCount = drafts.filter(entry => entry.player_id === currentUserId && entry.is_selected).length;
    if (!plan || plan.status !== "planning" || mySelectedCount === 0 || starting || lockedMemberIds.includes(currentUserId)) return;
    setStarting(true);
    setError("");
    setNotice("");
    const { error: lockError } = await supabase.from("weekly_plan_locks").insert({
      plan_id: plan.id,
      player_id: currentUserId
    });
    if (lockError && lockError.code !== "23505") {
      setError("Could not lock your goals.");
      setStarting(false);
      return;
    }

    const { data, error: startError } = await supabase.rpc("start_weekly_plan", {
      target_plan_id: plan.id
    });
    if (startError) {
      if (startError.message.includes("Each player must lock their own goals")) {
        setNotice("Your goals are locked. Waiting for the other player to review and lock their goals.");
      } else {
        setError(startError.message);
      }
    } else {
      setPlan({ ...plan, status: "started", started_week_id: data });
      setNotice("Everyone has locked their goals for " + targetWeekLabel + ".");
      await loadPlan();
    }
    if (startError) await loadPlan();
    setStarting(false);
  }

  function beginLockHold() {
    if (isStarted || starting || loading || lockedMemberIds.includes(currentUserId)) return;
    lockHoldTriggered.current = false;
    lockHoldTimer.current = setTimeout(() => {
      lockHoldTriggered.current = true;
      void lockMyGoals();
    }, 700);
  }

  function endLockHold() {
    if (lockHoldTimer.current) clearTimeout(lockHoldTimer.current);
    lockHoldTimer.current = null;
  }

  async function unlockNextWeek() {
    if (!plan || plan.status !== "started" || unlocking) return;
    if (!window.confirm(`Unlock the goals for ${targetWeekLabel}? You can edit and lock them again before the week begins.`)) return;
    setUnlocking(true);
    setError("");
    setNotice("");
    const { error: unlockError } = await supabase.rpc("unlock_weekly_plan", {
      target_plan_id: plan.id
    });
    if (unlockError) {
      setError(unlockError.message);
    } else {
      setPlan({ ...plan, status: "planning", started_week_id: null });
      setNotice("Plan unlocked. Edit the goals, then lock them again.");
      await loadPlan();
    }
    setUnlocking(false);
  }

  const ideas = entries.filter(entry => entry.entry_type === "idea");
  const drafts = entries.filter(entry => entry.entry_type === "draft");
  const selectedCount = drafts.filter(entry => entry.is_selected).length;
  const mySelectedCount = drafts.filter(entry => entry.player_id === currentUserId && entry.is_selected).length;
  const visibleDrafts = memberFilter === "both" ? drafts : drafts.filter(entry => entry.player_id === memberFilter);
  const isStarted = plan?.status === "started";
  const myGoalsLocked = lockedMemberIds.includes(currentUserId);

  return (
    <section className="weeklyPlanner" role="dialog" aria-modal="true" aria-labelledby="planner-title">
      <div className="weeklyPlannerInner">
        <button className="plannerBack" type="button" onClick={onClose}>← Back to game</button>

        <header className="plannerHeader">
          <p className="eyebrow">NEXT WEEK · {targetWeekLabel.toUpperCase()}</p>
          <h2 id="planner-title">Set up the week.</h2>
          <p>Keep goals going, adjust what changes, and save ideas for later.</p>
        </header>

        {isStarted && (
          <div className="plannerNotice">
            This iteration is ready for {targetWeekLabel}. The current game stays here until the new week begins. Your unconverted ideas will carry into the next planning round.
          </div>
        )}

        {loading ? (
          <p className="plannerLoading" role="status">Loading the shared plan…</p>
        ) : (
          <>
            <section className="plannerSection plannerGoalsSection" aria-labelledby="planner-drafts-title">
              <div className="plannerSectionHead">
                <div>
                  <h3 id="planner-drafts-title">Next week’s goals</h3>
                  <p>This week’s goals start selected. Edit or remove anything that should change.</p>
                </div>
                <span>{selectedCount} selected</span>
              </div>
              <div className="plannerMemberFilters" role="group" aria-label="Filter draft goals by player">
                <button type="button" aria-pressed={memberFilter === "both"} onClick={() => { setMemberFilter("both"); setDraftForId(currentUserId); }}>Both</button>
                {members.map(member => <button type="button" key={member.id} aria-pressed={memberFilter === member.id} onClick={() => { setMemberFilter(member.id); setDraftForId(member.id); }}>{member.displayName}</button>)}
              </div>
              {visibleDrafts.length === 0 ? (
                <p className="plannerEmpty">Turn an idea into a goal to start building next week.</p>
              ) : (
                <ul className="plannerDraftList">
                  {visibleDrafts.map(entry => {
                    const playerId = entry.player_id ?? currentUserId;
                    const setBy = entry.assigned_by ?? playerId;
                    const otherMembers = members.filter(member => member.id !== playerId);
                    const playerName = members.find(member => member.id === playerId)?.displayName ?? "Player";
                    const creatorName = members.find(member => member.id === (entry.drafted_by ?? entry.created_by))?.displayName;
                    const isSuggestion = (entry.drafted_by ?? entry.created_by) !== playerId;
                    const ownerLocked = lockedMemberIds.includes(playerId);
                    const isExpanded = expandedDraftIds.includes(entry.id);
                    const goalDetails = entry.goal_type === "daily"
                      ? `Daily · ${entry.points ?? 10} pts/day · ${playerName}`
                      : `One-time · ${entry.points ?? 50} pts · ${playerName}`;
                    return (
                      <li className={"plannerDraft " + (entry.is_selected ? "isSelected" : "")} key={entry.id}>
                        {isSuggestion && <p className="plannerSuggestionNote">Suggested for {playerName}{creatorName ? ` by ${creatorName}` : ""}. {playerId === currentUserId ? "Include it to accept." : `${playerName} must include and lock it.`}</p>}
                        {ownerLocked && <p className="plannerSuggestionNote">{playerName}&apos;s goals are locked.</p>}
                        <div className="plannerDraftSummary">
                          <span className="plannerGoalMarker" aria-hidden="true" />
                          <div className="plannerDraftSummaryText">
                            <strong>{entry.title}</strong>
                            <span>{goalDetails}</span>
                          </div>
                          <label className="plannerSelected">
                            <input type="checkbox" checked={entry.is_selected} disabled={isStarted || ownerLocked || playerId !== currentUserId}
                              onChange={event => void updateEntry(entry.id, { is_selected: event.target.checked })} />
                            <span>{playerId === currentUserId ? (isSuggestion ? "Accept" : "Include") : "Awaiting"}</span>
                          </label>
                          <button type="button" className="plannerEdit" aria-expanded={isExpanded}
                            aria-label={(isExpanded ? "Finish editing " : "Edit ") + entry.title}
                            onClick={() => setExpandedDraftIds(ids => isExpanded ? ids.filter(id => id !== entry.id) : [...ids, entry.id])}
                            disabled={isStarted || ownerLocked}>
                            {isExpanded ? "Done" : "Edit"}
                          </button>
                          <button type="button" className="plannerRemove" aria-label={"Remove " + entry.title}
                            onClick={() => void deleteEntry(entry.id)} disabled={isStarted || ownerLocked}>×</button>
                        </div>
                        {isExpanded && <>
                          <label className="plannerTitleEditor">
                            Goal title
                            <input
                              aria-label="Edit draft goal title"
                              defaultValue={entry.title}
                              maxLength={120}
                              key={entry.id + entry.updated_at}
                              disabled={isStarted || ownerLocked}
                              onBlur={event => {
                                const value = event.currentTarget.value.trim();
                                if (value && value !== entry.title) void updateEntry(entry.id, { title: value });
                              }}
                            />
                          </label>
                          <div className="plannerFields">
                          <label>
                            For
                            <select value={playerId} disabled={isStarted || ownerLocked}
                              onChange={event => {
                                const nextPlayer = event.target.value;
                                const nextAssigner = setBy === playerId
                                  ? nextPlayer
                                  : setBy === nextPlayer
                                    ? (members.find(member => member.id !== nextPlayer)?.id ?? nextPlayer)
                                    : setBy;
                                void updateEntry(entry.id, { player_id: nextPlayer, assigned_by: nextAssigner, is_selected: false });
                              }}>
                              {members.map(member => <option key={member.id} value={member.id}>{member.displayName}</option>)}
                            </select>
                          </label>
                          <label>
                            Set by
                            <select value={setBy} disabled={isStarted || ownerLocked}
                              onChange={event => void updateEntry(entry.id, { assigned_by: event.target.value })}>
                              <option value={playerId}>Self-selected</option>
                              {otherMembers.map(member => (
                                <option key={member.id} value={member.id}>Challenge by {member.displayName}</option>
                              ))}
                            </select>
                          </label>
                          <label>
                            Type
                            <select value={entry.goal_type ?? "oneTime"} disabled={isStarted || ownerLocked}
                              onChange={event => {
                                const type = event.target.value as "oneTime" | "daily";
                                void updateEntry(entry.id, { goal_type: type, points: type === "daily" ? 10 : 50 });
                              }}>
                              <option value="oneTime">One-time</option>
                              <option value="daily">Daily</option>
                            </select>
                          </label>
                          <label>
                            Points
                            <input type="number" min="1" max="1000" defaultValue={entry.points ?? 50}
                              key={entry.id + "-points-" + entry.updated_at}
                              disabled={isStarted || ownerLocked}
                              onBlur={event => {
                                const value = Number(event.currentTarget.value);
                                if (Number.isInteger(value) && value >= 1 && value <= 1000 && value !== entry.points) {
                                  void updateEntry(entry.id, { points: value });
                                } else if (!Number.isInteger(value) || value < 1 || value > 1000) {
                                  event.currentTarget.value = String(entry.points ?? 50);
                                }
                              }} />
                          </label>
                          </div>
                        </>}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="plannerSection plannerBacklogSection" aria-labelledby="planner-ideas-title">
              <div className="plannerSectionHead">
                <div>
                  <h3 id="planner-ideas-title">Backlog</h3>
                  <p>Ideas stay here until you turn one into a goal.</p>
                </div>
                <span>{ideas.length} {ideas.length === 1 ? "idea" : "ideas"}</span>
              </div>
              {ideas.length === 0 ? (
                <p className="plannerEmpty">No ideas yet. Add one to save it for later.</p>
              ) : (
                <ul className="plannerList">
                  {ideas.map(entry => (
                    <li className="plannerIdea" key={entry.id}>
                      <input
                        aria-label="Edit brainstorm idea"
                        defaultValue={entry.title}
                        maxLength={120}
                        key={entry.id + entry.updated_at}
                        disabled={isStarted}
                        onBlur={event => {
                          const value = event.currentTarget.value.trim();
                          if (value && value !== entry.title) void updateEntry(entry.id, { title: value });
                        }}
                      />
                      <div className="plannerIdeaActions">
                        <button type="button" className="plannerSecondary"
                          onClick={() => void makeDraft(entry)} disabled={isStarted || lockedMemberIds.includes(draftForId)}>
                          {draftForId === currentUserId ? "Make a goal" : "Suggest a goal"}
                        </button>
                        <button type="button" className="plannerRemove" aria-label={"Remove " + entry.title}
                          onClick={() => void deleteEntry(entry.id)} disabled={isStarted}>×</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <form className="plannerIdeaForm" onSubmit={event => void addIdea(event)}>
                <div>
                  <input id="planner-new-idea" value={idea} onChange={event => setIdea(event.target.value)}
                    placeholder="Add an idea…" maxLength={120} disabled={loading || isStarted || saving} />
                  <button type="submit" disabled={loading || isStarted || saving || !idea.trim()}>
                    {saving ? "Adding…" : "+ Add"}
                  </button>
                </div>
              </form>
            </section>
          </>
        )}

        {error && <p className="plannerError" role="alert">{error}</p>}
        {notice && <p className="plannerNotice" role="status">{notice}</p>}

        <footer className="plannerFooter">
          <span>{isStarted ? `Goals are locked for ${targetWeekLabel}.` : myGoalsLocked ? "Your goals are locked. The other player still needs to lock theirs." : "Hold to lock your goals on touch, or click to lock on desktop."}</span>
          <button type="button" className={"plannerStart " + (!isStarted ? "plannerLockButton" : "")}
            onPointerDown={!isStarted && !myGoalsLocked ? beginLockHold : undefined}
            onPointerUp={!isStarted && !myGoalsLocked ? endLockHold : undefined}
            onPointerLeave={!isStarted && !myGoalsLocked ? endLockHold : undefined}
            onPointerCancel={!isStarted && !myGoalsLocked ? endLockHold : undefined}
            onClick={() => {
              if (lockHoldTriggered.current) { lockHoldTriggered.current = false; return; }
              void (isStarted ? unlockNextWeek() : lockMyGoals());
            }}
            disabled={loading || starting || unlocking || (!isStarted && (mySelectedCount === 0 || myGoalsLocked))}>
            {isStarted ? unlocking ? "Unlocking…" : "Unlock to edit" : myGoalsLocked ? "Your goals are locked" : starting ? "Locking…" : "Lock my goals for next week"}
          </button>
        </footer>
      </div>
    </section>
  );
}
