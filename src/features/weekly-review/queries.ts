import type { AppSupabaseClient } from "@/features/shared/types";
import { paginatedRows } from "@/features/shared/paginated-rows";
import type { WeeklyReviewData } from "@/features/weekly-review/types";
import type { RoutineSyncRun, RoutineTask } from "@/lib/supabase/types";

export function loadAllRoutineTasks(client: AppSupabaseClient, userId: string) {
  return paginatedRows((from, to) => client.from("routine_tasks").select("*", { count: "exact" })
    .eq("user_id", userId).order("updated_at_google", { ascending: false }).order("id").range(from, to));
}

const waitingEvent = "HUB_WAITING_REASON";

export async function loadReviewTasks(client: AppSupabaseClient, userId: string) {
  const [tasks, changes] = await Promise.all([
    loadAllRoutineTasks(client, userId),
    paginatedRows((from, to) => client.from("routine_task_events")
      .select("routine_task_id,new_value", { count: "exact" })
      .eq("user_id", userId).eq("event_type", waitingEvent)
      .order("created_at").order("id").range(from, to)),
  ]);
  if (tasks.error || changes.error) return { data: null, error: tasks.error ?? changes.error };
  const reasons = new Map<string, string | null>();
  for (const change of changes.data ?? []) {
    if (change.routine_task_id) reasons.set(change.routine_task_id, typeof change.new_value === "string" ? change.new_value : null);
  }
  return { data: (tasks.data ?? []).map(task => ({ ...task, hub_waiting_reason: reasons.get(task.id) ?? null })), error: null };
}

export async function saveTaskWaitingReason(client: AppSupabaseClient, userId: string, task: RoutineTask, input: string) {
  const reason = input.trim() || null;
  if (reason === (task.hub_waiting_reason ?? null)) return { error: null };
  const { error } = await client.from("routine_task_events").insert({
    user_id: userId, routine_task_id: task.id, google_task_id: task.google_task_id, event_type: waitingEvent,
    previous_value: task.hub_waiting_reason ?? null, new_value: reason, metadata: { source: "hub" },
  });
  return { error };
}

export async function loadLastFullSync(client: AppSupabaseClient, userId: string) {
  const result = await client.from("routine_sync_runs").select("*").eq("user_id", userId)
    .eq("provider", "google_tasks").eq("status", "success")
    .order("finished_at", { ascending: false, nullsFirst: false }).limit(1).maybeSingle();
  const run = result.data;
  const start = Date.parse(run?.started_at ?? ""), end = Date.parse(run?.finished_at ?? "");
  return { data: run?.status === "success" && end >= start && Number.isInteger(run.tasks_seen) && run.tasks_seen >= 0 ? run : null, error: result.error };
}

// Each full sync stamps every item it actually read. Completed tasks remain available as history.
export function tasksForLastFullSync(tasks: RoutineTask[], run: RoutineSyncRun | null) {
  if (!run) return tasks;
  const start = Date.parse(run.started_at), end = Date.parse(run.finished_at ?? "");
  return tasks.filter(task => {
    if (task.status === "completed" || task.completed_at) return true;
    const seen = Date.parse(task.last_seen_at);
    return run.tasks_seen > 0 && seen >= start && seen <= end;
  });
}

export async function loadWeeklyReviewData(
  client: AppSupabaseClient,
  userId: string,
): Promise<{ data: WeeklyReviewData | null; error: { message: string } | null }> {
  const [
    connectionResult,
    categoriesResult,
    listsResult,
    tasksResult,
    eventsResult,
    reportsResult,
    aiSummariesResult,
    syncRunsResult,
    lastFullSync,
  ] = await Promise.all([
    client
      .from("routine_google_connections")
      .select("status,connected_at,last_sync_at,last_sync_attempt_at,last_successful_sync_at,last_sync_error,auto_sync_enabled")
      .eq("user_id", userId)
      .eq("provider", "google_tasks")
      .maybeSingle(),
    client.from("routine_categories").select("*").eq("user_id", userId).order("name", { ascending: true }),
    client.from("routine_task_lists").select("*").eq("user_id", userId).order("title", { ascending: true }),
    loadReviewTasks(client, userId),
    client.from("routine_task_events").select("*").eq("user_id", userId).order("event_at", { ascending: false }).limit(500),
    client.from("routine_weekly_reports").select("*").eq("user_id", userId).order("week_start_date", { ascending: false }).limit(20),
    client.from("routine_ai_summaries").select("*").eq("user_id", userId).order("week_start", { ascending: false }).limit(20),
    client.from("routine_sync_runs").select("*").eq("user_id", userId).order("started_at", { ascending: false }).limit(10),
    loadLastFullSync(client, userId),
  ]);

  const error =
    connectionResult.error ||
    categoriesResult.error ||
    listsResult.error ||
    tasksResult.error ||
    eventsResult.error ||
    reportsResult.error ||
    aiSummariesResult.error ||
    syncRunsResult.error || lastFullSync.error;

  if (error) {
    console.error("Erro técnico ao carregar revisão semanal:", error);
    return { data: null, error: { message: "Não foi possível carregar a revisão semanal." } };
  }

  return {
    data: {
      connection: connectionResult.data ?? null,
      categories: categoriesResult.data ?? [],
      taskLists: listsResult.data ?? [],
      tasks: tasksResult.data ?? [],
      events: eventsResult.data ?? [],
      weeklyReports: reportsResult.data ?? [],
      aiSummaries: aiSummariesResult.data ?? [],
      syncRuns: syncRunsResult.data ?? [],
      lastFullSync: lastFullSync.data,
    },
    error: null,
  };
}

export async function updateTaskConfirmedCategory(
  client: AppSupabaseClient,
  userId: string,
  taskId: string,
  categoryId: string | null,
) {
  const result = await client
    .from("routine_tasks")
    .update({ confirmed_category_id: categoryId })
    .eq("user_id", userId)
    .eq("id", taskId);

  if (result.error) {
    console.error("Erro técnico ao confirmar categoria da tarefa:", result.error);
    return { error: { message: "Não foi possível confirmar a categoria." } };
  }

  return { error: null };
}
