import type { RoutineSyncRun, RoutineTask, RoutineTaskEvent, RoutineTaskList, RoutineTaskSnapshot } from "@/lib/supabase/types";
import { tasksForLastFullSync } from "@/features/weekly-review/queries";
import { isOpenRecommendationTask, isRecord, recommendationContext, taskHref } from "@/features/weekly-review/recommendations";

export const retrospectivePeriods = { "7d": "7 dias", "1m": "1 mês", "3m": "3 meses", "9m": "9 meses", "1y": "1 ano" } as const;
export type RetrospectivePeriod = keyof typeof retrospectivePeriods;
const timeZone = "America/Cuiaba";
const civilDate = new Intl.DateTimeFormat("sv-SE", { timeZone });
const offsetFormat = new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "longOffset" });
const oneDay = 86_400_000;

export function retrospectiveRange(period: RetrospectivePeriod, now = new Date()) {
  const lastDay = civilDate.format(now);
  const tomorrow = new Date(Date.parse(lastDay + "T00:00:00Z") + oneDay);
  const start = new Date(tomorrow);
  if (period === "7d") {
    start.setUTCDate(start.getUTCDate() - 7);
  } else {
    const months = { "1m": 1, "3m": 3, "9m": 9, "1y": 12 }[period];
    start.setUTCDate(1);
    start.setUTCMonth(start.getUTCMonth() - months);
    const monthEnd = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
    start.setUTCDate(Math.min(tomorrow.getUTCDate(), monthEnd));
  }
  const firstDay = start.toISOString().slice(0, 10);
  const zone = offsetFormat.formatToParts(start).find(part => part.type === "timeZoneName")?.value.replace("GMT", "") || "Z";
  return { firstDay, lastDay, from: new Date(firstDay + "T00:00:00" + zone).toISOString(), until: now.toISOString() };
}

type PeriodRange = ReturnType<typeof retrospectiveRange>;
export type Observation = Pick<RoutineTaskSnapshot, "id" | "routine_task_id" | "google_task_id" | "google_task_list_id" | "title" | "status" | "completed_at" | "snapshot_at"> & { parent_id?: string | null };
export type Change = Pick<RoutineTaskEvent, "id" | "google_task_id" | "event_type" | "event_at" | "previous_value" | "new_value" | "sync_run_id">;
export type CoverageRun = Pick<RoutineSyncRun, "started_at" | "finished_at">;
export type RetrospectiveExample = { id: string; title: string; href: string; at: string; group: string; groupKey: string };
type Example = RetrospectiveExample;
type Delivery = Example & { openAgain: boolean; cycles: number };
export type RetroGroup = { key: string; name: string; deliveries: number; changes: number; example: Example };

// Keep one entry per original Google completion. Repeated snapshots can be far larger than the report.
export function retrospectiveEvidence(range: PeriodRange, tasks: RoutineTask[], lists: Pick<RoutineTaskList, "google_task_list_id" | "title">[]) {
  const byId = new Map(tasks.map(task => [task.google_task_id, task]));
  const byList = new Map(lists.map(list => [list.google_task_list_id, list.title]));
  const from = Date.parse(range.from), until = Date.parse(range.until);
  const completions = new Map<string, Map<number, Example>>();
  const reopened = new Map<string, Example>();
  const lastStatus = new Map<string, string>();
  const movements = new Map<string, Example>();
  const changedIds = new Set<string>();
  const groupHistory = new Map<string, { observedAt: number; key: string; label: string }[]>();
  const inRange = (at: string) => Date.parse(at) >= from && Date.parse(at) <= until;

  function example(id: string, at: string, snapshot?: Observation): Example | null {
    const task = byId.get(id);
    if (!task && !snapshot) return null;
    const parentId = snapshot ? snapshot.parent_id : task?.parent_google_task_id;
    const parent = parentId ? byId.get(parentId) : null;
    const listId = snapshot?.google_task_list_id ?? task?.google_task_list_id ?? "";
    const list = byList.get(listId);
    return {
      id, at, title: snapshot?.title ?? task!.title,
      href: task ? taskHref(task) : "?task=" + encodeURIComponent(snapshot!.routine_task_id),
      group: parent ? "Tarefa-pai · " + parent.title : list ? "Lista · " + list : "Sem lista identificada",
      groupKey: parent ? "parent:" + parent.google_task_id : "list:" + listId,
    };
  }
  function completion(id: string, completedAt: string | null, snapshot?: Observation) {
    if (!completedAt || !inRange(completedAt)) return;
    const at = Date.parse(completedAt);
    const episodes = completions.get(id) ?? new Map<number, Example>();
    if (!episodes.has(at)) {
      const row = example(id, completedAt, snapshot);
      if (row) episodes.set(at, row);
    }
    if (episodes.size) completions.set(id, episodes);
  }
  function addLatest(target: Map<string, Example>, row: Example | null, key = row?.id) {
    if (!row || !key) return;
    const previous = target.get(key);
    if (!previous || Date.parse(row.at) > Date.parse(previous.at)) target.set(key, row);
  }

  function snapshot(row: Observation) {
    const previous = lastStatus.get(row.google_task_id);
    const observation = example(row.google_task_id, row.snapshot_at, row);
    const history = groupHistory.get(row.google_task_id) ?? [];
    if (observation && observation.groupKey !== history.at(-1)?.key) {
      history.push({ observedAt: Date.parse(row.snapshot_at), key: observation.groupKey, label: observation.group });
      groupHistory.set(row.google_task_id, history);
    }
    if (row.status === "completed") completion(row.google_task_id, row.completed_at, row);
    if (previous === "completed" && row.status === "needsAction" && inRange(row.snapshot_at)) {
      addLatest(reopened, example(row.google_task_id, row.snapshot_at, row));
    }
    lastStatus.set(row.google_task_id, row.status);
  }
  function change(row: Change, observedBy = row.event_at) {
    if (!inRange(row.event_at)) return;
    if (row.event_type === "COMPLETED" && isRecord(row.new_value) && typeof row.new_value.completed_at === "string") {
      completion(row.google_task_id, row.new_value.completed_at);
    }
    if (row.event_type === "REOPENED") {
      addLatest(reopened, example(row.google_task_id, row.event_at));
      if (isRecord(row.previous_value) && typeof row.previous_value.completed_at === "string") {
        completion(row.google_task_id, row.previous_value.completed_at);
      }
    }
    if (["DUE_DATE_CHANGED", "MOVED_LIST", "TITLE_CHANGED", "NOTES_CHANGED", "REOPENED"].includes(row.event_type) ||
        (row.event_type === "PRIORITIZED" && row.previous_value !== null)) {
      const entry = example(row.google_task_id, row.event_at);
      if (!entry) return;
      const asOf = Date.parse(observedBy);
      const history = groupHistory.get(entry.id);
      const observed = history?.findLast(item => item.observedAt <= asOf) ?? history?.[0];
      if (observed) {
        entry.group = observed.label;
        entry.groupKey = observed.key;
      }
      if (row.event_type === "MOVED_LIST" && isRecord(row.new_value) && typeof row.new_value.google_task_list_id === "string" && !entry.groupKey.startsWith("parent:")) {
        const listId = row.new_value.google_task_list_id;
        entry.groupKey = "list:" + listId;
        entry.group = "Lista · " + (typeof row.new_value.title === "string" ? row.new_value.title : byList.get(listId) ?? listId);
      }
      changedIds.add(entry.id);
      addLatest(movements, entry, JSON.stringify([entry.id, entry.groupKey]));
    }
    // Historical COMPLETED events timestamp the poll. Their timestamp never substitutes for Google's completed_at.
  }
  function finish(lastFull: RoutineSyncRun | null, runs: CoverageRun[]) {
    for (const task of tasks) {
      if (task.status === "completed") completion(task.google_task_id, task.completed_at);
    }
    const deliveries: Delivery[] = [];
    const groups = new Map<string, { deliveries: Set<string>; changes: Set<string>; example: Example }>();
    function countGroup(row: Example, field: "deliveries" | "changes") {
      const group = groups.get(row.groupKey) ?? { deliveries: new Set<string>(), changes: new Set<string>(), example: row };
      group[field].add(row.id);
      if (Date.parse(row.at) > Date.parse(group.example.at)) group.example = row;
      groups.set(row.groupKey, group);
    }
    let cycles = 0;
    const recent = (a: Example, b: Example) => Date.parse(b.at) - Date.parse(a.at) || a.title.localeCompare(b.title, "pt-BR");
    for (const [id, episodes] of completions) {
      const rows = [...episodes.values()].sort(recent);
      cycles += rows.length;
      for (const row of rows) countGroup(row, "deliveries");
      const observed = byId.get(id)?.status ?? lastStatus.get(id);
      deliveries.push({ ...rows[0], openAgain: observed === "needsAction", cycles: rows.length });
    }
    for (const row of movements.values()) countGroup(row, "changes");
    const projects: RetroGroup[] = [...groups.entries()].map(([key, group]) => ({
      key, name: group.example.group, example: group.example, deliveries: group.deliveries.size, changes: group.changes.size,
    })).sort((a, b) => b.deliveries - a.deliveries || b.changes - a.changes || a.name.localeCompare(b.name, "pt-BR"));
    const stalled: (Example & { dependency: string | null })[] = [];
    const stalledKnown = Boolean(lastFull?.finished_at && inRange(lastFull.finished_at));
    if (lastFull && stalledKnown) {
      const current = tasksForLastFullSync(tasks, lastFull);
      const { blocked } = recommendationContext(current, byList, range.lastDay, 0);
      const waiting = new Map(blocked.map(task => [task.taskId, task.dependency]));
      for (const task of current) {
        if (!isOpenRecommendationTask(task) || !task.updated_at_google || !(Date.parse(task.updated_at_google) < from) ||
            changedIds.has(task.google_task_id) || reopened.has(task.google_task_id) || completions.has(task.google_task_id)) continue;
        const row = example(task.google_task_id, task.updated_at_google);
        if (row) stalled.push({ ...row, dependency: waiting.get(task.id) ?? null });
      }
    }
    const dates = runs.map(run => Date.parse(run.finished_at ?? "")).filter(n => Number.isFinite(n) && n <= until).sort((a, b) => a - b);
    const first = dates[0], last = dates[dates.length - 1];
    const observedDays = dates.filter(at => at >= from);
    const bounds = first !== undefined ? [Math.max(first, from), ...observedDays, until] : [];
    let gapDays = 0;
    for (let i = 1; i < bounds.length; i++) gapDays = Math.max(gapDays, Math.floor((bounds[i] - bounds[i - 1]) / oneDay));
    return {
      range, deliveries: deliveries.sort(recent), cycles, projects,
      reopened: [...reopened.values()].sort(recent), stalled: stalled.sort((a, b) => -recent(a, b)),
      coverage: { since: first === undefined ? null : new Date(first).toISOString(), latest: last === undefined ? null : new Date(last).toISOString(), gapDays, completeReads: observedDays.length, stalledKnown },
    };
  }
  return { snapshot, change, finish };
}

export type RetrospectiveReport = ReturnType<ReturnType<typeof retrospectiveEvidence>["finish"]>;
