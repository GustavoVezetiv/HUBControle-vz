import type { AppSupabaseClient } from "@/features/shared/types";
import type { WeeklyReviewData } from "@/features/weekly-review/types";
import { loadLastFullSync, loadReviewTasks } from "@/features/weekly-review/queries";
import { retrospectiveEvidence, retrospectiveRange, type Change, type CoverageRun, type RetrospectivePeriod } from "@/features/weekly-review/retrospective";
import type { RoutineTaskList } from "@/lib/supabase/types";

// Fetch a bounded batch concurrently; evidence must still see snapshots in chronological order.
export async function visitRetrospectivePages<T>(
  query: (from: number, to: number) => PromiseLike<{ data: T[] | null; count: number | null; error: unknown }>,
  consume: (row: T) => void,
) {
  const size = 500;
  const parallel = 3;
  async function readPage(offset: number, expected?: number) {
    const { data, count, error } = await query(offset, offset + size - 1);
    if (error || !data || count === null || !Number.isSafeInteger(count) || (expected !== undefined && count !== expected) ||
        data.length !== Math.min(size, count - offset)) {
      throw new Error("A leitura do período ficou incompleta. Atualize a retrospectiva.");
    }
    return { data, count };
  }
  const first = await readPage(0);
  first.data.forEach(consume);
  for (let start = size; start < first.count; start += size * parallel) {
    const pending = [];
    const end = Math.min(start + size * parallel, first.count);
    for (let offset = start; offset < end; offset += size) pending.push(readPage(offset, first.count));
    const pages = await Promise.all(pending);
    for (const page of pages) page.data.forEach(consume);
  }
}

export async function loadRetrospective(client: AppSupabaseClient, userId: string, data: Pick<WeeklyReviewData, "tasks" | "lastFullSync">, period: RetrospectivePeriod, signal: AbortSignal) {
  const range = retrospectiveRange(period);
  const runs: (CoverageRun & { id: string })[] = [];
  const lists: Pick<RoutineTaskList, "google_task_list_id" | "title">[] = [];
  await Promise.all([
    visitRetrospectivePages((from, to) => client.from("routine_sync_runs")
      .select("id,started_at,finished_at", { count: "exact" }).eq("user_id", userId)
      .eq("provider", "google_tasks").eq("status", "success").lte("finished_at", range.until)
      .order("finished_at").order("id").range(from, to).abortSignal(signal), row => runs.push(row)),
    visitRetrospectivePages((from, to) => client.from("routine_task_lists")
      .select("google_task_list_id,title", { count: "exact" }).eq("user_id", userId)
      .order("id").range(from, to).abortSignal(signal), row => lists.push(row)),
  ]);
  let { tasks, lastFullSync } = data;
  const latestId = runs.at(-1)?.id;
  if (latestId !== lastFullSync?.id) {
    // Another tab or the scheduled sync may have finished since the weekly page loaded.
    const [freshTasks, freshRun] = await Promise.all([loadReviewTasks(client, userId), loadLastFullSync(client, userId)]);
    if (freshTasks.error || !freshTasks.data || freshRun.error || freshRun.data?.id !== latestId) {
      throw new Error("A sincronização mudou durante a consulta. Atualize a retrospectiva.");
    }
    tasks = freshTasks.data;
    lastFullSync = freshRun.data;
  }
  const evidence = retrospectiveEvidence(range, tasks, lists);
  const lastBefore = runs.filter(run => Date.parse(run.finished_at ?? "") < Date.parse(range.from)).at(-1);
  const readSnapshots = (start: string, end: string) => visitRetrospectivePages((from, to) => client.from("routine_task_snapshots")
    .select("id,routine_task_id,google_task_id,google_task_list_id,title,status,completed_at,snapshot_at,parent_id:raw_json->>parent", { count: "exact" })
    .eq("user_id", userId).gte("snapshot_at", start).lte("snapshot_at", end)
    .order("snapshot_at").order("id").range(from, to).abortSignal(signal), evidence.snapshot);
  async function readObservations() {
    if (lastBefore?.finished_at) await readSnapshots(lastBefore.started_at, lastBefore.finished_at);
    await readSnapshots(range.from, range.until);
  }
  const changes: Change[] = [];
  await Promise.all([
    readObservations(),
    visitRetrospectivePages<Change>((from, to) => client.from("routine_task_events")
      .select("id,google_task_id,event_type,event_at,previous_value,new_value,sync_run_id", { count: "exact" })
      .eq("user_id", userId).gte("event_at", range.from).lte("event_at", range.until)
      .in("event_type", ["COMPLETED", "REOPENED", "DUE_DATE_CHANGED", "MOVED_LIST", "TITLE_CHANGED", "NOTES_CHANGED", "PRIORITIZED"])
      .order("event_at").order("id").range(from, to).abortSignal(signal), row => changes.push(row)),
  ]);
  const observedBy = new Map(runs.map(run => [run.id, run.finished_at]));
  for (const row of changes) evidence.change(row, observedBy.get(row.sync_run_id ?? "") ?? row.event_at);
  return evidence.finish(lastFullSync, runs);
}
