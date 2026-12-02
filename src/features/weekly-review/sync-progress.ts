export type SyncListProgress = {
  stage: "reading" | "saving";
  processedLists: number;
  totalLists: number;
};

export type SyncDisplayProgress = {
  stage: "discovering" | SyncListProgress["stage"] | "refreshing" | "visible";
  processedLists: number;
  totalLists: number | null;
  startedAt: number;
  finishedAt?: number;
};

// Count each fully read list, followed by persistence and display of the saved run.
export function syncProgressPercent(progress: SyncDisplayProgress) {
  if (progress.stage === "visible") return 100;
  if (progress.totalLists === null) return null;
  const stepsDone = progress.processedLists + Number(progress.stage === "refreshing");
  return Math.floor(100 * stepsDone / (progress.totalLists + 2));
}
