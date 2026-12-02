import type { RoutineTask } from "@/lib/supabase/types";

export type WeeklyRecommendation = {
  taskId: string;
  title: string;
  href: string;
  dueDate: string | null;
  updatedAt: string | null;
  reason: string;
  firstStep: string;
  missingInfo: string | null;
};

export type WeeklyRecommendations = {
  asOf: string;
  items: WeeklyRecommendation[];
  uncertainties: string[];
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isOpenRecommendationTask(task: RoutineTask) {
  return task.status === "needsAction" && !task.completed_at && !task.is_hidden && !(isRecord(task.raw_json) && task.raw_json.deleted === true);
}

function googleTaskUrl(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.origin === "https://tasks.google.com" && !url.username && !url.password && /^\/task\/[^/]+\/?$/.test(url.pathname)) return url.href;
  } catch { /* Older snapshots may have no usable webViewLink. */ }
  return null;
}

export function taskHref(task: Pick<RoutineTask, "id" | "raw_json">) {
  const link = isRecord(task.raw_json) ? task.raw_json.webViewLink : null;
  return googleTaskUrl(link) ?? `?task=${encodeURIComponent(task.id)}`;
}

export function readWeeklyRecommendations(input: unknown): WeeklyRecommendations | null {
  const record = isRecord(input) && isRecord(input.recommendations) ? input.recommendations : null;
  if (!record || typeof record.asOf !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(record.asOf) ||
      !Array.isArray(record.items) || record.items.length > 3 || !Array.isArray(record.uncertainties)) return null;

  const items: WeeklyRecommendation[] = [];
  for (const item of record.items) {
    if (!isRecord(item) || typeof item.taskId !== "string" || !item.taskId || typeof item.title !== "string" ||
        typeof item.reason !== "string" || typeof item.firstStep !== "string" || items.some(other => other.taskId === item.taskId)) return null;
    items.push({
      taskId: item.taskId, title: item.title, href: googleTaskUrl(item.href) ?? `?task=${encodeURIComponent(item.taskId)}`,
      reason: item.reason, firstStep: item.firstStep, dueDate: typeof item.dueDate === "string" ? item.dueDate : null,
      updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : null, missingInfo: typeof item.missingInfo === "string" ? item.missingInfo : null,
    });
  }
  return { asOf: record.asOf, items, uncertainties: record.uncertainties.filter((line): line is string => typeof line === "string") };
}

function normalized(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

// Check explicit dependency clauses only. Google Tasks' parent field describes hierarchy.
const dependencyClause = /^(?:(?:status|situacao)\s*:\s*)?(?:(?:esta|estou)\s+)?(?:bloqueio|bloquead[oa](?:\s+(?:por|ate))?|(?:depende|dependente)\s+d[aeo]|dependencias?|aguardando|aguardar|esperando|blocked\s+by|depends\s+on|waiting\s+(?:for|on))\b\s*[:–—-]?\s*(.*)/;

function pendingDependency(task: RoutineTask, byTitle: Map<string, RoutineTask[]>) {
  for (const line of [task.title, ...(task.notes ?? "").split(/[\n;]|[.!?]\s+|\s[-–—]\s+/)]) {
    const clause = normalized(line).replace(/^[-*•]\s*/, "");
    const dependency = clause.match(dependencyClause)?.[1];
    if (dependency === undefined || /^(?:nenhum[a]?|resolvid[oa]|concluid[oa]|liberad[oa]|sem bloqueio)\b/.test(dependency)) continue;
    const target = dependency.replace(/^[“"'«\s]+|[”"'».!\s]+$/g, "");
    const matches = byTitle.get(target) ?? [];
    if (matches.length === 1 && matches[0].status === "completed") continue;
    return line.trim().slice(0, 240);
  }
  return null;
}

export function recommendationContext(tasks: RoutineTask[], lists: Map<string, string>, asOf: string, limit = 80) {
  const byTitle = new Map<string, RoutineTask[]>();
  const byGoogleId = new Map(tasks.map(task => [task.google_task_id, task]));
  for (const task of tasks) {
    const key = normalized(task.title);
    const namesakes = byTitle.get(key) ?? [];
    namesakes.push(task);
    byTitle.set(key, namesakes);
  }

  const blocked: { title: string; dependency: string }[] = [];
  const available = tasks.filter(task => {
    if (!isOpenRecommendationTask(task)) return false;
    const dependency = pendingDependency(task, byTitle);
    if (dependency) {
      blocked.push({ title: task.title, dependency });
      return false;
    }
    return true;
  });
  const dateNumber = (date: string) => Date.parse(date.slice(0, 10) + "T00:00:00Z") / 86_400_000;
  const today = dateNumber(asOf);
  const candidates = available.map(task => {
    const days = task.due_date ? dateNumber(task.due_date) - today : null;
    const list = lists.get(task.google_task_list_id) ?? "";
    // Due commitments lead the shortlist. An undated execution task can outrank a distant deadline.
    const rank = days !== null && days < 0 ? 0 : days !== null && days <= 7 ? 1 : /geral|hoje|trabalho|projet|prioridade/i.test(list) ? 2 : 3;
    return { task, list, days, rank };
  }).sort((a, b) => a.rank - b.rank || (a.days ?? Infinity) - (b.days ?? Infinity) || a.task.id.localeCompare(b.task.id))
    .slice(0, limit).map(({ task, list, days }, index) => ({
      task,
      evidence: {
        ref: `T${index + 1}`, title: task.title, list, due: task.due_date, daysToDue: days,
        notes: task.notes?.slice(0, 1400) ?? null,
        parentTitle: byGoogleId.get(task.parent_google_task_id ?? "")?.title ?? null,
      },
    }));
  return { candidates, blocked, omitted: available.length - candidates.length };
}

export type RecommendationContext = ReturnType<typeof recommendationContext>;

export function resolveRecommendations(text: string, context: RecommendationContext, asOf: string): WeeklyRecommendations | null {
  let answer: unknown;
  try { answer = JSON.parse(text); } catch { return null; }
  if (!isRecord(answer) || !Array.isArray(answer.items) || !Array.isArray(answer.uncertainties) || answer.items.length > 3) return null;
  if (!answer.uncertainties.every((line: unknown) => typeof line === "string" && line.trim().length > 0)) return null;
  const uncertainties = (answer.uncertainties as string[]).slice(0, 4).map(line => line.trim());
  // A shorter ranking is legitimate only if the model explains the missing evidence.
  if (answer.items.length < Math.min(3, context.candidates.length) && !uncertainties.length) return null;
  const items: WeeklyRecommendation[] = [];
  for (const item of answer.items) {
    if (!isRecord(item) || typeof item.reason !== "string" || !item.reason.trim() || typeof item.firstStep !== "string" || !item.firstStep.trim() ||
        (item.missingInfo != null && typeof item.missingInfo !== "string")) return null;
    const task = context.candidates.find(candidate => candidate.evidence.ref === item.ref)?.task;
    if (!task || items.some(existing => existing.taskId === task.id)) return null;
    const missing = typeof item.missingInfo === "string" ? item.missingInfo.trim() : "";
    items.push({
      taskId: task.id, title: task.title, href: taskHref(task), updatedAt: task.updated_at_google, dueDate: task.due_date,
      reason: item.reason.trim(), firstStep: item.firstStep.trim(), missingInfo: missing || (!task.due_date ? "Prazo não registrado." : null),
    });
  }
  for (const task of context.blocked.slice(0, 3)) uncertainties.push(`${task.title} — ${task.dependency}`);
  if (context.omitted) uncertainties.push(`A seleção considerou ${context.candidates.length} tarefas abertas priorizadas por prazo e lista. Outras ${context.omitted} ficaram fora desta análise.`);
  return { asOf, items, uncertainties: Array.from(new Set(uncertainties)) };
}

export function recommendationsText(result: WeeklyRecommendations) {
  const sections = result.items.map((item, i) => [`${i + 1}. ${item.title}`, item.reason, `Primeiro passo: ${item.firstStep}`, item.missingInfo, item.href].filter(Boolean).join("\n"));
  if (!sections.length) sections.push("Nenhuma tarefa pronta para recomendar agora.");
  if (result.uncertainties.length) sections.push(["Para decidir", ...result.uncertainties].join("\n"));
  return sections.join("\n\n");
}
