import type {
  RoutineCategory,
  RoutineAiSummary,
  RoutineGoogleConnection,
  RoutineTask,
  RoutineTaskEvent,
  RoutineTaskList,
  RoutineSyncRun,
  RoutineWeeklyReport,
} from "@/lib/supabase/types";

export type WeeklyReviewData = {
  connection: Pick<RoutineGoogleConnection, "status" | "connected_at" | "last_sync_at" | "last_sync_attempt_at" | "last_successful_sync_at" | "last_sync_error" | "auto_sync_enabled"> | null;
  categories: RoutineCategory[];
  taskLists: RoutineTaskList[];
  tasks: RoutineTask[];
  events: RoutineTaskEvent[];
  weeklyReports: RoutineWeeklyReport[];
  aiSummaries: RoutineAiSummary[];
  syncRuns: RoutineSyncRun[];
  lastFullSync: RoutineSyncRun | null;
};

export type WeeklyReviewSummary = {
  completedThisWeek: RoutineTask[];
  createdAfterBaselineEvents: RoutineTaskEvent[];
  prioritizedEvents: RoutineTaskEvent[];
  reopenedEvents: RoutineTaskEvent[];
  dueDateChangedEvents: RoutineTaskEvent[];
  realEventsThisWeek: RoutineTaskEvent[];
  openTasks: RoutineTask[];
  priorityQueueTasks: RoutineTask[];
  openRecentTasks: RoutineTask[];
  staleTasks: RoutineTask[];
  overdueTasks: RoutineTask[];
  tasksWithoutDate: RoutineTask[];
  tasksDueThisWeek: RoutineTask[];
  eventsThisWeek: RoutineTaskEvent[];
  areaMostWorked: { label: string; count: number } | null;
  areaLeastAttention: { label: string; count: number } | null;
  hasInflatedInitialEvents: boolean;
  countByList: Array<{ label: string; count: number }>;
  countByCategory: Array<{ label: string; count: number }>;
};
