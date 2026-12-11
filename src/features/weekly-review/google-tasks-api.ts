export type GoogleTaskListPayload = {
  id: string;
  title: string;
  updated?: string;
  selfLink?: string;
};

export type GoogleTaskPayload = {
  id: string;
  title?: string;
  notes?: string;
  status?: string;
  due?: string;
  completed?: string;
  updated?: string;
  parent?: string;
  position?: string;
  hidden?: boolean;
  deleted?: boolean;
};

const baseUrl = "https://tasks.googleapis.com/tasks/v1";

export function fetchGoogleTaskLists(accessToken: string) {
  return fetchGooglePages<GoogleTaskListPayload>(new URL(`${baseUrl}/users/@me/lists`), accessToken, "listas");
}

export function fetchGoogleTasks(accessToken: string, taskListId: string, options: { updatedMin?: string } = {}) {
  const url = new URL(`${baseUrl}/lists/${encodeURIComponent(taskListId)}/tasks`);
  url.searchParams.set("showCompleted", "true");
  url.searchParams.set("showHidden", "true");
  if (options.updatedMin) url.searchParams.set("updatedMin", options.updatedMin);
  return fetchGooglePages<GoogleTaskPayload>(url, accessToken, "tarefas");
}

async function fetchGooglePages<T>(url: URL, accessToken: string, resource: "listas" | "tarefas") {
  const results: T[] = [];
  const seenTokens = new Set<string>();
  url.searchParams.set("maxResults", "100");
  while (true) {
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      return { data: null, error: `Não foi possível ler ${resource} do Google Tasks (HTTP ${response.status}).` };
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.error ||
      (payload.items !== undefined && !Array.isArray(payload.items))) {
      return { data: null, error: `O Google Tasks retornou uma página de ${resource} inválida.` };
    }
    for (const item of payload.items ?? []) {
      if (!item || typeof item.id !== "string" || !item.id || (resource === "listas" && typeof item.title !== "string")) {
        return { data: null, error: `O Google Tasks retornou dados incompletos na página de ${resource}.` };
      }
      results.push(item);
    }
    const next = payload.nextPageToken;
    if (next === undefined || next === "") return { data: results, error: null };
    if (typeof next !== "string" || seenTokens.has(next)) {
      return { data: null, error: `O Google Tasks retornou paginação inconsistente em ${resource}.` };
    }
    seenTokens.add(next);
    url.searchParams.set("pageToken", next);
  }
}
