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
  draft_category: DraftCategory;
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
  const [editingDraft, setEditingDraft] = useState<PlanEntry | null>(null);
  const [editDraftTitle, setEditDraftTitle] = useState("");
  const [editDraftCategory, setEditDraftCategory] = useState<DraftCategory>("self");
  const [editDraftType, setEditDraftType] = useState<"oneTime" | "daily">("oneTime");
  const [editDraftPoints, setEditDraftPoints] = useState("50");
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
        .select("id, plan_id, title, entry_type, player_id, assigned_by, draft_category, goal_type, points, is_selected, created_by, drafted_by, updated_at")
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
              .select("id, plan_id, title, entry_type, player_id, assigned_by, draft_category, goal_type, points, is_selected, created_by, drafted_by, updated_at");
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
    if (category === "challenge" && playerId !== currentUserId) {
      setError("Draft challenge ideas for Lindsey in your conversation with her.");
      return;
    }
    setSaving(true);
    setError("");
    const { error: insertError } = await supabase.from("weekly_plan_entries").insert({
      plan_id: plan.id,
      title: newGoalTitle.trim(),
      entry_type: "draft",
      player_id: playerId,
      assigned_by: category === "self" || playerId === currentUserId ? playerId : otherPlayer?.id,
      draft_category: category,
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

  async function updateEntry(id: string, changes: Partial<PlanEntry>): Promise<boolean> {
    if (!plan || plan.status !== "planning") return false;
    setError("");
    const { error: updateError } = await supabase.from("weekly_plan_entries")
      .update({ ...changes, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("plan_id", plan.id);
    if (updateError) {
      setError("Could not save that change.");
      return false;
    }
    await loadPlan();
    return true;
  }

  function openDraftEditor(entry: PlanEntry) {
    const playerId = entry.player_id ?? currentUserId;
    setEditingDraft(entry);
    setEditDraftTitle(entry.title);
    setEditDraftCategory(entry.draft_category ?? ((entry.assigned_by ?? playerId) === playerId ? "self" : "challenge"));
    setEditDraftType(entry.goal_type ?? "oneTime");
    setEditDraftPoints(String(entry.points ?? 50));
    setError("");
  }

  async function saveDraftEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingDraft || !editDraftTitle.trim() || saving) return;
    const playerId = editingDraft.player_id ?? currentUserId;
    const otherPlayer = members.find(member => member.id !== playerId);
    if (editDraftCategory === "challenge" && playerId !== currentUserId) {
      setError("Draft challenge ideas for Lindsey in your conversation with her.");
      return;
    }
    const points = Number(editDraftPoints);
    if (!Number.isInteger(points) || points < 1 || points > 1000) {
      setError("Points must be between 1 and 1,000.");
      return;
    }
    setSaving(true);
    const saved = await updateEntry(editingDraft.id, {
      title: editDraftTitle.trim(),
      assigned_by: editDraftCategory === "self" || playerId === currentUserId ? playerId : otherPlayer?.id,
      draft_category: editDraftCategory,
      goal_type: editDraftType,
      points
    });
    if (saved) setEditingDraft(null);
    setSaving(false);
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
  const selfDrafts = playerDrafts.filter(entry => (entry.draft_category ?? ((entry.assigned_by ?? selectedPlayerId) === selectedPlayerId ? "self" : "challenge")) === "self");
  const challengeDrafts = playerDrafts.filter(entry => (entry.draft_category ?? ((entry.assigned_by ?? selectedPlayerId) === selectedPlayerId ? "self" : "challenge")) === "challenge");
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
    const canAddChallenge = selectedPlayerId === currentUserId;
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
              <button type="button" className={category === "challenge" ? "selected" : ""} onClick={() => setQuickAddCategory("challenge")} disabled={!canAddChallenge}>Challenge</button>
            </div>
          </div>
        )}
        {category === "challenge" && selectedPlayerId === currentUserId && (
          <p className="plannerQuickAddHint">Your challenge. It will appear in My Goals when next week starts.</p>
        )}
        <div className="plannerQuickAddChoice">
          <span>How does it score?</span>
          <div className="seg">
            <button type="button" className={newGoalType === "oneTime" ? "selected" : ""} onClick={() => setNewGoalType("oneTime")}>One-time · 50 pts</button>
            <button type="button" className={newGoalType === "daily" ? "selected" : ""} onClick={() => setNewGoalType("daily")}>Daily · 10/day</button>
          </div>
        </div>
        <div className="plannerQuickAddActions">
          <button className="plannerQuickAddSubmit" type="submit" disabled={isStarted || saving || !newGoalTitle.trim() || lockedMemberIds.includes(selectedPlayerId) || (category === "challenge" && !canAddChallenge)}>
            {saving ? "Adding…" : "Add to next week"}
          </button>
          <button className="plannerQuickAddCancel" type="button" onClick={() => setQuickAdd(null)}>Cancel</button>
        </div>
      </form>
    );
  }

  function renderDraft(entry: PlanEntry) {
    const playerId = entry.player_id ?? selectedPlayerId;
    const playerName = members.find(member => member.id === playerId)?.displayName ?? "Player";
    const creatorName = members.find(member => member.id === (entry.drafted_by ?? entry.created_by))?.displayName;
    const isSuggestion = (entry.drafted_by ?? entry.created_by) !== playerId;
    const ownerLocked = lockedMemberIds.includes(playerId);
    const goalDetails = entry.goal_type === "daily"
      ? `Daily · ${entry.points ?? 10} pts/day`
      : `One-time · ${entry.points ?? 50} pts`;
    const pointsLabel = entry.goal_type === "daily" ? `${entry.points ?? 10}/day` : `+${entry.points ?? 50}`;
    return (
      <li className={"goalCard plannerDraft " + (entry.is_selected ? "isSelected" : "")} key={entry.id}>
        <div className="goalTop">
          <button type="button" className={"check " + (entry.is_selected ? "plannerIncluded" : "")}
            aria-label={(entry.is_selected ? "Exclude " : "Include ") + entry.title + " for next week"}
            aria-pressed={entry.is_selected}
            disabled={isStarted || ownerLocked || playerId !== currentUserId}
            onClick={() => void updateEntry(entry.id, { is_selected: !entry.is_selected })}>
            {entry.is_selected ? "✓" : ""}
          </button>
          <div className="goalText">
            <b>{entry.title}</b>
            <small>{goalDetails}</small>
          </div>
          <span className="pts">{pointsLabel}</span>
          <div className="goalActions">
            <button type="button" onClick={() => openDraftEditor(entry)} aria-label={"Edit " + entry.title} title="Edit" disabled={isStarted || ownerLocked}>✎</button>
            <button type="button" onClick={() => void deleteEntry(entry.id)} aria-label={"Delete " + entry.title} title="Delete" disabled={isStarted || ownerLocked}>⌫</button>
          </div>
        </div>
        {isSuggestion && <p className="plannerSuggestionNote">Drafted for {playerName}{creatorName ? ` by ${creatorName}` : ""}. {playerId === currentUserId ? "Include it if you want it." : `${playerName} still reviews and locks their own goals.`}</p>}
        {ownerLocked && <p className="plannerSuggestionNote">{playerName}&apos;s goals are locked.</p>}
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

        <section className="card plannerGameCard" aria-labelledby="planner-title">
          <header className="plannerGameCardHead">
            <div>
              <p className="eyebrow">NEXT WEEK&apos;S DRAFT · {targetWeekLabel.toUpperCase()}</p>
              <h2 id="planner-title">Make your moves for next week.</h2>
            </div>
            <button className="add" type="button" onClick={() => openQuickAdd("top")} disabled={loading || isStarted}>
              ＋ Add goal
            </button>
          </header>
          <p className="plannerGameIntro">Choose a player, keep what still fits, and draft what should change.</p>

          <div className="scoreboard multiplayer plannerPlayerTiles" role="group" aria-label="Choose whose goals to plan">
            {members.map(member => (
              <button type="button" key={member.id} className={"score " + (selectedPlayerId === member.id ? "active" : "")}
                aria-pressed={selectedPlayerId === member.id}
                onClick={() => { setMemberFilter(member.id); setQuickAdd(null); }}>
                <span className="avatar" aria-hidden="true">{member.displayName[0]?.toUpperCase() ?? "?"}</span>
                <span><small>Draft goals for</small><strong>{member.displayName}</strong><em>next week</em></span>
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
                    <p>{selectedPlayerId === currentUserId
                      ? "Personal challenges you want to take on next week."
                      : "Challenge ideas for Lindsey are best discussed together for now."}</p>
                  </div>
                  <button className="miniAdd" type="button" aria-label="Add a challenge goal"
                    onClick={() => openQuickAdd("challenge")} disabled={isStarted || lockedMemberIds.includes(selectedPlayerId) || selectedPlayerId !== currentUserId}>＋</button>
                </div>
                {renderQuickAdd("challenge")}
                <div className="goals">
                  {challengeDrafts.length ? (
                    <ul className="plannerDraftList">{challengeDrafts.map(renderDraft)}</ul>
                  ) : (
                    <button className="emptyGoals" type="button" onClick={() => openQuickAdd("challenge")} disabled={isStarted || lockedMemberIds.includes(selectedPlayerId) || selectedPlayerId !== currentUserId}>
                      ＋ Add a challenge here
                    </button>
                  )}
                </div>
              </section>
            </>
          )}
          {!loading && <p className="plannerSelectionCount">{selectedCount} goals selected for next week</p>}
        </section>

        {editingDraft && (
          <div className="modalBack plannerEditModalBack" onClick={() => setEditingDraft(null)}>
            <form className="modal" onClick={event => event.stopPropagation()} onSubmit={event => void saveDraftEdit(event)}>
              <p className="eyebrow">EDIT GOAL · {selectedPlayerName.toUpperCase()}</p>
              <h2>Change the play.</h2>
              <label>
                Goal
                <input autoFocus value={editDraftTitle} onChange={event => setEditDraftTitle(event.target.value)} maxLength={120} required />
              </label>
              <p className="choiceLabel">Who set it?</p>
              <div className="seg">
                <button type="button" className={editDraftCategory === "self" ? "selected" : ""} onClick={() => setEditDraftCategory("self")}>Self-selected</button>
                <button type="button" className={editDraftCategory === "challenge" ? "selected" : ""}
                  onClick={() => setEditDraftCategory("challenge")} disabled={(editingDraft.player_id ?? currentUserId) !== currentUserId}>Challenge</button>
              </div>
              <p className="choiceLabel">How does it score?</p>
              <div className="seg">
                <button type="button" className={editDraftType === "oneTime" ? "selected" : ""} onClick={() => { setEditDraftType("oneTime"); setEditDraftPoints("50"); }}>One-time · 50 pts</button>
                <button type="button" className={editDraftType === "daily" ? "selected" : ""} onClick={() => { setEditDraftType("daily"); setEditDraftPoints("10"); }}>Daily · 10/day</button>
              </div>
              <label>
                Points
                <input type="number" min="1" max="1000" value={editDraftPoints} onChange={event => setEditDraftPoints(event.target.value)} required />
              </label>
              {error && <p className="plannerError" role="alert">{error}</p>}
              <button className="primary" type="submit" disabled={saving || !editDraftTitle.trim()}>{saving ? "Saving…" : "Save changes"}</button>
              <button className="plannerQuickAddCancel plannerModalCancel" type="button" onClick={() => setEditingDraft(null)}>Cancel</button>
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
