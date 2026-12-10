"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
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
  const [showGoalModal, setShowGoalModal] = useState(false);
  const [goalTitle, setGoalTitle] = useState("");
  const [goalPlayerId, setGoalPlayerId] = useState(initialPlayerId);
  const [goalAssignedBy, setGoalAssignedBy] = useState(initialPlayerId);
  const [goalType, setGoalType] = useState<"oneTime" | "daily">("oneTime");
  const [memberFilter, setMemberFilter] = useState(initialPlayerId);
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

  function openGoalModal(kind: "self" | "challenge" = "self") {
    const playerId = memberFilter;
    const otherMember = members.find(member => member.id !== playerId);
    setGoalPlayerId(playerId);
    setGoalAssignedBy(kind === "challenge" ? (currentUserId !== playerId ? currentUserId : otherMember?.id ?? playerId) : playerId);
    setGoalTitle("");
    setGoalType("oneTime");
    setShowGoalModal(true);
  }

  async function addGoal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!plan || plan.status !== "planning" || !goalTitle.trim() || saving) return;
    setSaving(true);
    setError("");
    const { error: insertError } = await supabase.from("weekly_plan_entries").insert({
      plan_id: plan.id,
      title: goalTitle.trim(),
      entry_type: "draft",
      player_id: goalPlayerId,
      assigned_by: goalAssignedBy,
      goal_type: goalType,
      points: goalType === "daily" ? 10 : 50,
      is_selected: goalPlayerId === currentUserId && goalAssignedBy === goalPlayerId,
      created_by: currentUserId,
      drafted_by: currentUserId
    });
    if (insertError) setError("Could not add that goal.");
    else {
      setGoalTitle("");
      setShowGoalModal(false);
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
  const visibleDrafts = drafts.filter(entry => entry.player_id === memberFilter);
  const myGoals = visibleDrafts.filter(entry => (entry.assigned_by ?? memberFilter) === memberFilter);
  const challengeGoals = visibleDrafts.filter(entry => (entry.assigned_by ?? memberFilter) !== memberFilter);
  const isStarted = plan?.status === "started";
  const myGoalsLocked = lockedMemberIds.includes(currentUserId);
  const possiblePoints = (entry: PlanEntry) => entry.goal_type === "daily" ? (entry.points ?? 10) * 7 : entry.points ?? 50;
  const playerPoints = (playerId: string) => {
    const playerDrafts = drafts.filter(entry => entry.player_id === playerId);
    return {
      selected: playerDrafts.filter(entry => entry.is_selected).reduce((sum, entry) => sum + possiblePoints(entry), 0),
      possible: playerDrafts.reduce((sum, entry) => sum + possiblePoints(entry), 0)
    };
  };

  function renderGoalSection(title: string, subtitle: string, goals: PlanEntry[], kind: "self" | "challenge") {
    return (
      <div className="goalSection">
        <div className="goalSectionHead">
          <div><h3>{title}</h3><p>{subtitle}</p></div>
          <button className="miniAdd" type="button" aria-label={"Add goal to " + title} onClick={() => openGoalModal(kind)} disabled={isStarted || lockedMemberIds.includes(memberFilter)}>＋</button>
        </div>
        <div className="goals">
          {goals.length === 0 ? (
            <button className="emptyGoals" type="button" onClick={() => openGoalModal(kind)} disabled={isStarted || lockedMemberIds.includes(memberFilter)}>＋ Add a goal here</button>
          ) : goals.map(entry => {
            const playerId = entry.player_id ?? memberFilter;
            const setBy = entry.assigned_by ?? playerId;
            const ownerLocked = lockedMemberIds.includes(playerId);
            const canSelect = playerId === currentUserId && !ownerLocked && !isStarted;
            const assignerName = members.find(member => member.id === setBy)?.displayName ?? "Player";
            return (
              <article className="goalCard plannerGoalCard" key={entry.id}>
                <div className="goalTop">
                  <button type="button" className="check" aria-label={(entry.is_selected ? "Remove " : "Include ") + entry.title}
                    aria-pressed={entry.is_selected} disabled={!canSelect}
                    onClick={() => void updateEntry(entry.id, { is_selected: !entry.is_selected })}>
                    {entry.is_selected ? "✓" : ""}
                  </button>
                  <div className="goalText">
                    <input className="plannerGoalTitle" aria-label="Edit planned goal title" defaultValue={entry.title} maxLength={120}
                      key={entry.id + entry.updated_at} disabled={isStarted || ownerLocked}
                      onBlur={event => {
                        const value = event.currentTarget.value.trim();
                        if (value && value !== entry.title) void updateEntry(entry.id, { title: value });
                      }} />
                    <small>{entry.goal_type === "daily" ? "↻ Daily · 10/day" : "One-time · 50 pts"}{kind === "challenge" ? " · Challenge by " + assignerName : ""}</small>
                  </div>
                  <span className="pts">{entry.goal_type === "daily" ? "+" + possiblePoints(entry) : "+" + possiblePoints(entry)}</span>
                  <div className="goalActions">
                    <button type="button" aria-label={"Remove " + entry.title} title="Remove" disabled={isStarted || ownerLocked} onClick={() => void deleteEntry(entry.id)}>⌫</button>
                  </div>
                </div>
                {kind === "challenge" && playerId === currentUserId && !entry.is_selected && !isStarted && (
                  <button className="plannerAccept" type="button" onClick={() => void updateEntry(entry.id, { is_selected: true })}>Accept challenge</button>
                )}
                {ownerLocked && <p className="plannerSuggestionNote">{members.find(member => member.id === playerId)?.displayName ?? "Player"}&apos;s goals are locked.</p>}
              </article>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <section className="weeklyPlanner" role="dialog" aria-modal="true" aria-labelledby="planner-title">
      <div className="weeklyPlannerInner">
        <button className="plannerBack" type="button" onClick={onClose}>← Back to game</button>

        <header className="plannerHeader">
          <p className="eyebrow">NEXT WEEK · {targetWeekLabel.toUpperCase()}</p>
          <h2 id="planner-title">Plan next week’s game.</h2>
          <p>Choose a player, add their goals, then each player locks their own list.</p>
        </header>

        {isStarted && (
          <div className="plannerNotice">
            Next week is ready for {targetWeekLabel}. The current game stays here until the new week begins.
          </div>
        )}

        {loading ? (
          <p className="plannerLoading" role="status">Loading the shared plan…</p>
        ) : (
          <>
            <section className={"scoreboard plannerScoreboard " + (members.length === 2 ? "duel" : "multiplayer")} aria-label="Next week player scores">
              {members.map((member, index) => {
                const points = playerPoints(member.id);
                return (
                  <Fragment key={member.id}>
                    {members.length === 2 && index === 1 && <div className="versus"><b>VS</b><span>NEXT WEEK</span></div>}
                    <button type="button" className={"score " + (member.id === memberFilter ? "active" : "")} aria-pressed={member.id === memberFilter}
                      onClick={() => setMemberFilter(member.id)}>
                      <span className="avatar">{member.displayName[0]?.toUpperCase() ?? "?"}</span>
                      <span><small>{member.displayName}</small><strong>{points.selected}</strong><em>/ {points.possible} pts</em></span>
                    </button>
                  </Fragment>
                );
              })}
            </section>

            <section className="card plannerGameCard">
              <div className="sectionHead">
                <div>
                  <p className="eyebrow">{(members.find(member => member.id === memberFilter)?.displayName ?? "PLAYER").toUpperCase()}&apos;S WEEK</p>
                  <h2>Make your moves.</h2>
                </div>
                <button className="add" type="button" onClick={() => openGoalModal("self")} disabled={isStarted || lockedMemberIds.includes(memberFilter)}>＋ Add goal</button>
              </div>
              <p className="plannerGoalsIntro">Your goals are selected automatically. Challenges need the player’s approval.</p>
              {renderGoalSection("My Goals", "Goals this player chose for themselves", myGoals, "self")}
              {renderGoalSection("Challenges", "Goals another player set for them", challengeGoals, "challenge")}
              <p className="plannerSelectionSummary">{selectedCount} goals selected for next week</p>
            </section>
          </>
        )}

        {showGoalModal && !isStarted && (
          <div className="modalBack" onClick={() => setShowGoalModal(false)}>
            <form className="modal plannerIdeaModal" onClick={event => event.stopPropagation()} onSubmit={event => void addGoal(event)}>
              <p className="eyebrow">NEXT WEEK · {targetWeekLabel.toUpperCase()}</p>
              <h2>Add a goal for {members.find(member => member.id === goalPlayerId)?.displayName ?? "this player"}.</h2>
              <label>
                Goal
                <input autoFocus value={goalTitle} onChange={event => setGoalTitle(event.target.value)}
                  placeholder="e.g. Read before bed" maxLength={120} disabled={saving} />
              </label>
              {members.length > 1 && (
                <label>
                  Who set it?
                  <select value={goalAssignedBy} onChange={event => setGoalAssignedBy(event.target.value)} disabled={saving}>
                    <option value={goalPlayerId}>Self-selected</option>
                    {members.filter(member => member.id !== goalPlayerId).map(member => (
                      <option key={member.id} value={member.id}>Challenge by {member.displayName}</option>
                    ))}
                  </select>
                </label>
              )}
              <p className="choiceLabel">How does it score?</p>
              <div className="seg">
                <button type="button" className={goalType === "oneTime" ? "selected" : ""} onClick={() => setGoalType("oneTime")}>One-time · 50 pts</button>
                <button type="button" className={goalType === "daily" ? "selected" : ""} onClick={() => setGoalType("daily")}>Daily · 10/day</button>
              </div>
              <div className="plannerIdeaModalActions">
                <button className="add" type="button" onClick={() => setShowGoalModal(false)}>Cancel</button>
                <button className="primary" type="submit" disabled={saving || !goalTitle.trim()}>{saving ? "Adding…" : "Add goal"}</button>
              </div>
            </form>
          </div>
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
