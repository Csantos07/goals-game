"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createClient } from "@/lib/supabase/client";

type PlannerMember = { id: string; displayName: string };
type PlannerStatus = "planning" | "started";
type DraftCategory = "self" | "challenge";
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
  const [memberFilter, setMemberFilter] = useState(initialPlayerId);
  const [quickAdd, setQuickAdd] = useState<"top" | DraftCategory | null>(null);
  const [quickAddCategory, setQuickAddCategory] = useState<DraftCategory>("self");
  const [newGoalTitle, setNewGoalTitle] = useState("");
  const [newGoalType, setNewGoalType] = useState<"oneTime" | "daily">("oneTime");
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

  async function addDraftGoal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const playerId = members.some(member => member.id === memberFilter) ? memberFilter : currentUserId;
    const category = quickAdd === "top" ? quickAddCategory : quickAdd;
    if (!plan || plan.status !== "planning" || !newGoalTitle.trim() || !category || saving) return;
    if (lockedMemberIds.includes(playerId)) {
      setError("Those goals are already locked.");
      return;
    }
    const otherPlayer = members.find(member => member.id !== playerId);
    if (category === "challenge" && !otherPlayer) {
      setError("A challenge needs another player to set it.");
      return;
    }
    setSaving(true);
    setError("");
    const { error: insertError } = await supabase.from("weekly_plan_entries").insert({
      plan_id: plan.id,
      title: newGoalTitle.trim(),
      entry_type: "draft",
      player_id: playerId,
      assigned_by: category === "self" ? playerId : otherPlayer?.id,
      goal_type: newGoalType,
      points: newGoalType === "daily" ? 10 : 50,
      is_selected: playerId === currentUserId,
      created_by: currentUserId,
      drafted_by: currentUserId
    });
    if (insertError) setError("Could not add that goal.");
    else {
      setNewGoalTitle("");
      setQuickAdd(null);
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

  const drafts = entries.filter(entry => entry.entry_type === "draft");
  const selectedCount = drafts.filter(entry => entry.is_selected).length;
  const mySelectedCount = drafts.filter(entry => entry.player_id === currentUserId && entry.is_selected).length;
  const selectedPlayerId = members.some(member => member.id === memberFilter) ? memberFilter : currentUserId;
  const selectedPlayerName = members.find(member => member.id === selectedPlayerId)?.displayName ?? "Player";
  const playerDrafts = drafts.filter(entry => entry.player_id === selectedPlayerId);
  const selfDrafts = playerDrafts.filter(entry => (entry.assigned_by ?? selectedPlayerId) === selectedPlayerId);
  const challengeDrafts = playerDrafts.filter(entry => (entry.assigned_by ?? selectedPlayerId) !== selectedPlayerId);
  const isStarted = plan?.status === "started";
  const myGoalsLocked = lockedMemberIds.includes(currentUserId);

  function openQuickAdd(placement: "top" | DraftCategory) {
    setQuickAdd(placement);
    setQuickAddCategory(placement === "challenge" ? "challenge" : "self");
    setNewGoalTitle("");
    setNewGoalType("oneTime");
    setError("");
  }

  function renderQuickAdd(placement: "top" | DraftCategory) {
    if (quickAdd !== placement) return null;
    const category = placement === "top" ? quickAddCategory : placement;
    const otherPlayer = members.find(member => member.id !== selectedPlayerId);
    return (
      <form className="plannerQuickAdd" onSubmit={event => void addDraftGoal(event)}>
        <label className="plannerQuickAddTitle">
          Goal
          <input
            autoFocus
            value={newGoalTitle}
            onChange={event => setNewGoalTitle(event.target.value)}
            placeholder={category === "challenge" ? `A challenge for ${selectedPlayerName}…` : "What do you want to work on?"}
            maxLength={120}
            disabled={isStarted || saving || lockedMemberIds.includes(selectedPlayerId)}
          />
        </label>
        {placement === "top" && (
          <div className="plannerQuickAddChoice">
            <span>What kind of goal?</span>
            <div className="seg">
              <button type="button" className={category === "self" ? "selected" : ""} onClick={() => setQuickAddCategory("self")}>Self-selected</button>
              <button type="button" className={category === "challenge" ? "selected" : ""} onClick={() => setQuickAddCategory("challenge")} disabled={!otherPlayer}>Challenge</button>
            </div>
          </div>
        )}
        {category === "challenge" && otherPlayer && (
          <p className="plannerQuickAddHint">Challenge set by {otherPlayer.displayName}</p>
        )}
        <div className="plannerQuickAddChoice">
          <span>How does it score?</span>
          <div className="seg">
            <button type="button" className={newGoalType === "oneTime" ? "selected" : ""} onClick={() => setNewGoalType("oneTime")}>One-time · 50 pts</button>
            <button type="button" className={newGoalType === "daily" ? "selected" : ""} onClick={() => setNewGoalType("daily")}>Daily · 10/day</button>
          </div>
        </div>
        <div className="plannerQuickAddActions">
          <button className="plannerQuickAddSubmit" type="submit" disabled={isStarted || saving || !newGoalTitle.trim() || lockedMemberIds.includes(selectedPlayerId) || (category === "challenge" && !otherPlayer)}>
            {saving ? "Adding…" : "Add to next week"}
          </button>
          <button className="plannerQuickAddCancel" type="button" onClick={() => setQuickAdd(null)}>Cancel</button>
        </div>
      </form>
    );
  }

  function renderDraft(entry: PlanEntry) {
    const playerId = entry.player_id ?? selectedPlayerId;
    const setBy = entry.assigned_by ?? playerId;
    const otherMembers = members.filter(member => member.id !== playerId);
    const playerName = members.find(member => member.id === playerId)?.displayName ?? "Player";
    const creatorName = members.find(member => member.id === (entry.drafted_by ?? entry.created_by))?.displayName;
    const isSuggestion = (entry.drafted_by ?? entry.created_by) !== playerId;
    const ownerLocked = lockedMemberIds.includes(playerId);
    const isExpanded = expandedDraftIds.includes(entry.id);
    const goalDetails = entry.goal_type === "daily"
      ? `Daily · ${entry.points ?? 10} pts/day`
      : `One-time · ${entry.points ?? 50} pts`;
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
            <input aria-label="Edit draft goal title" defaultValue={entry.title} maxLength={120}
              key={entry.id + entry.updated_at} disabled={isStarted || ownerLocked}
              onBlur={event => {
                const value = event.currentTarget.value.trim();
                if (value && value !== entry.title) void updateEntry(entry.id, { title: value });
              }} />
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
                {otherMembers.map(member => <option key={member.id} value={member.id}>Challenge by {member.displayName}</option>)}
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
                key={entry.id + "-points-" + entry.updated_at} disabled={isStarted || ownerLocked}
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
  }

  return (
    <section className="weeklyPlanner" role="dialog" aria-modal="true" aria-labelledby="planner-title">
      <div className="weeklyPlannerInner">
        <button className="plannerBack" type="button" onClick={onClose}>← Back to game</button>

        {isStarted && (
          <div className="plannerNotice">
            Goals for {targetWeekLabel} are locked. The current game stays here until the new week begins.
          </div>
        )}

        <section className="plannerGameCard" aria-labelledby="planner-title">
          <header className="plannerGameCardHead">
            <div>
              <p className="eyebrow">NEXT WEEK · {targetWeekLabel.toUpperCase()}</p>
              <h2 id="planner-title">Make your moves for next week.</h2>
            </div>
            <button className="add" type="button" onClick={() => openQuickAdd("top")} disabled={loading || isStarted}>
              ＋ Add goal
            </button>
          </header>
          <p className="plannerGameIntro">Choose a player, keep what still fits, and draft what should change.</p>

          <div className="plannerMemberFilters" role="group" aria-label="Choose whose goals to plan">
            {members.map(member => (
              <button type="button" key={member.id} aria-pressed={selectedPlayerId === member.id}
                onClick={() => { setMemberFilter(member.id); setQuickAdd(null); }}>
                <span className="plannerPlayerAvatar" aria-hidden="true">{member.displayName[0]?.toUpperCase() ?? "?"}</span>
                {member.displayName}
              </button>
            ))}
          </div>

          {loading ? (
            <p className="plannerLoading" role="status">Loading the shared plan…</p>
          ) : (
            <>
              {renderQuickAdd("top")}
              <section className="goalSection plannerGoalSection" aria-labelledby="planner-self-title">
                <div className="goalSectionHead">
                  <div>
                    <h3 id="planner-self-title">My Goals</h3>
                    <p>Goals {selectedPlayerId === currentUserId ? "you" : selectedPlayerName} chose.</p>
                  </div>
                  <button className="miniAdd" type="button" aria-label="Add a self-selected goal"
                    onClick={() => openQuickAdd("self")} disabled={isStarted || lockedMemberIds.includes(selectedPlayerId)}>＋</button>
                </div>
                {renderQuickAdd("self")}
                <div className="goals">
                  {selfDrafts.length ? (
                    <ul className="plannerDraftList">{selfDrafts.map(renderDraft)}</ul>
                  ) : (
                    <button className="emptyGoals" type="button" onClick={() => openQuickAdd("self")} disabled={isStarted || lockedMemberIds.includes(selectedPlayerId)}>
                      ＋ Add a goal here
                    </button>
                  )}
                </div>
              </section>

              <section className="goalSection plannerGoalSection" aria-labelledby="planner-challenges-title">
                <div className="goalSectionHead">
                  <div>
                    <h3 id="planner-challenges-title">Challenges</h3>
                    <p>Goals set by another player for {selectedPlayerId === currentUserId ? "you" : selectedPlayerName}.</p>
                  </div>
                  <button className="miniAdd" type="button" aria-label="Add a challenge goal"
                    onClick={() => openQuickAdd("challenge")} disabled={isStarted || lockedMemberIds.includes(selectedPlayerId) || members.length < 2}>＋</button>
                </div>
                {renderQuickAdd("challenge")}
                <div className="goals">
                  {challengeDrafts.length ? (
                    <ul className="plannerDraftList">{challengeDrafts.map(renderDraft)}</ul>
                  ) : (
                    <button className="emptyGoals" type="button" onClick={() => openQuickAdd("challenge")} disabled={isStarted || lockedMemberIds.includes(selectedPlayerId) || members.length < 2}>
                      ＋ Add a challenge here
                    </button>
                  )}
                </div>
              </section>
            </>
          )}
          {!loading && <p className="plannerSelectionCount">{selectedCount} goals selected for next week</p>}
        </section>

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
