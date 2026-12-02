#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import vm from "node:vm";
import ts from "typescript";

// Load the real TypeScript modules, including aliases, while isolating Gemini and the database.
let fetchFixture = () => { throw new Error("Unexpected network in weekly review test"); };
const env = { GEMINI_API_KEY: "fixture-only" };
const moduleCache = new Map();
function loadModule(name) {
  if (moduleCache.has(name)) return moduleCache.get(name);
  const filename = path.resolve("src", `${name}.ts`);
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  const localRequire = (specifier) => {
    if (specifier === "node:crypto") return { default: crypto };
    if (specifier.startsWith("@/")) return loadModule(specifier.slice(2));
    if (specifier.startsWith(".")) return loadModule(path.posix.join(path.posix.dirname(name), specifier));
    throw new Error(`Unexpected weekly review test dependency: ${specifier}`);
  };
  vm.runInNewContext(`(function(require,module,exports){${code}\n})`, {
    URL, AbortSignal, console, process: { env }, fetch: (...args) => fetchFixture(...args),
  }, { filename })(localRequire, loaded, loaded.exports);
  moduleCache.set(name, loaded.exports);
  return loaded.exports;
}

const { buildWeeklyDerivedData } = loadModule("features/weekly-review/derived");
const { buildWeeklyAiInputSummary, requestGeminiWeeklyAnalysis, generateWeeklyAiAnalysis } = loadModule("features/weekly-review/ai-analysis");
const { recommendationContext, resolveRecommendations, readWeeklyRecommendations } = loadModule("features/weekly-review/recommendations");
const { loadLastFullSync, tasksForLastFullSync } = loadModule("features/weekly-review/queries");
const { upsertTasksAndEvents } = loadModule("features/weekly-review/sync");

const weekStart = "2026-06-15";
const weekEnd = "2026-06-21";

const taskLists = [
  list({ id: "list-work", title: "Trabalho", is_priority_queue: false }),
  list({ id: "list-priority", title: "Geral/Hoje", is_priority_queue: true }),
];

const categories = [
  category({ id: "cat-work", name: "Trabalho" }),
  category({ id: "cat-personal", name: "Pessoal" }),
];

const tasks = [
  task({
    id: "task-inherited",
    google_task_id: "google-inherited",
    google_task_list_id: "list-priority",
    confirmed_category_id: "cat-work",
    status: "needsAction",
    due_date: null,
    updated_at_google: "2026-06-20T09:00:00.000Z",
  }),
  task({
    id: "task-moved",
    google_task_id: "google-moved",
    google_task_list_id: "list-priority",
    confirmed_category_id: "cat-personal",
    status: "needsAction",
    due_date: "2026-06-18",
    updated_at_google: "2026-06-20T09:00:00.000Z",
  }),
  task({
    id: "task-completed",
    google_task_id: "google-completed",
    google_task_list_id: "list-work",
    confirmed_category_id: "cat-work",
    status: "completed",
    due_date: "2026-06-17",
    completed_at: "2026-06-18T08:00:00.000Z",
    updated_at_google: "2026-06-18T08:00:00.000Z",
  }),
  task({
    id: "task-overdue",
    google_task_id: "google-overdue",
    google_task_list_id: "list-work",
    confirmed_category_id: "cat-personal",
    status: "needsAction",
    due_date: "2026-06-16",
    updated_at_google: "2026-06-17T08:00:00.000Z",
  }),
];

const events = [
  event({
    id: "event-created-inherited",
    google_task_id: "google-inherited",
    event_type: "CREATED",
    previous_value: null,
    new_value: { title: "Herdada" },
    event_at: "2026-06-16T09:00:00.000Z",
    sync_run_id: "sync-1",
  }),
  event({
    id: "event-prioritized-inherited",
    google_task_id: "google-inherited",
    event_type: "PRIORITIZED",
    previous_value: null,
    new_value: { list: "Geral/Hoje" },
    event_at: "2026-06-16T09:00:00.000Z",
    sync_run_id: "sync-1",
  }),
  event({
    id: "event-created-real",
    google_task_id: "google-moved",
    event_type: "CREATED",
    previous_value: { status: "missing" },
    new_value: { title: "Nova tarefa" },
    event_at: "2026-06-18T09:00:00.000Z",
    sync_run_id: "sync-2",
  }),
  event({
    id: "event-moved-list-priority",
    google_task_id: "google-moved",
    event_type: "MOVED_LIST",
    previous_value: { google_task_list_id: "list-work" },
    new_value: { google_task_list_id: "list-priority", title: "Geral/Hoje" },
    metadata: { prioritized: true },
    event_at: "2026-06-19T10:00:00.000Z",
    sync_run_id: "sync-3",
  }),
  event({
    id: "event-prioritized-real",
    google_task_id: "google-moved",
    event_type: "PRIORITIZED",
    previous_value: { list: "list-work" },
    new_value: { list: "Geral/Hoje" },
    event_at: "2026-06-19T10:00:00.000Z",
    sync_run_id: "sync-3",
  }),
  event({
    id: "event-due-date",
    google_task_id: "google-moved",
    event_type: "DUE_DATE_CHANGED",
    previous_value: "2026-06-20",
    new_value: "2026-06-18",
    event_at: "2026-06-19T11:00:00.000Z",
    sync_run_id: "sync-3",
  }),
];

const derived = buildWeeklyDerivedData(tasks, events, taskLists, categories, weekStart, weekEnd);

assert.equal(derived.hasInflatedInitialEvents, true, "inherited first-sync events should be detected");
assert.equal(derived.inheritedPriorityEventsThisWeek.length, 1, "inherited prioritized event should remain visible technically");
assert.equal(derived.createdAfterBaselineEvents.length, 1, "only created-after-baseline should count as real creation");
assert.equal(derived.prioritizedEvents.length, 1, "a real move to priority should count once even with MOVED_LIST + PRIORITIZED");
assert.equal(derived.realEventsThisWeek.some((item) => item.id === "event-prioritized-inherited"), false, "inherited priority should stay out of real events");
assert.equal(derived.realEventsThisWeek.some((item) => item.id === "event-created-inherited"), false, "inherited created should stay out of real events");
assert.equal(derived.priorityQueueTasks.length, 2, "current priority queue state should remain available as context");

const aiInput = buildWeeklyAiInputSummary({ tasks, events, taskLists, categories, syncRuns: [], priorSummaries: [], profile: null, connection: null }, weekStart, weekEnd);

assert.equal(aiInput.movimento_semana.priorizadas_reais, 1, "AI payload should use real priority count only");
assert.equal(aiInput.movimento_semana.criadas_apos_baseline, 1, "AI payload should keep only created-after-baseline");
assert.equal(aiInput.estado_atual.total_em_geral_hoje, 2, "AI payload should keep current priority queue as context");
assert.equal(
  aiInput.eventos_relevantes.some((item) => item.tarefa === "Tarefa herdada"),
  false,
  "AI payload should not send inherited priority noise",
);

const asOf = "2026-12-02";
const fixture = (id, fields) => ({
  ...task({ id, google_task_id: "google-" + id, google_task_list_id: "list-work" }), ...fields,
});
const examples = [
  fixture("overdue", { title: "Enviar orçamento", due_date: "2026-12-01", notes: "Usar a planilha revisada.", raw_json: { webViewLink: "https://tasks.google.com/task/budget" } }),
  fixture("soon", { title: "Revisar material", due_date: "2026-12-03", notes: "Comparar o anexo com a versão aprovada." }),
  fixture("undated", { title: "Listar referências", notes: "Começar pelas duas publicações já salvas.", parent_google_task_id: "google-blocked" }),
  fixture("blocked", { title: "Enviar contrato", notes: "Aguardando aprovação do jurídico.", due_date: "2026-11-28" }),
  fixture("done", { title: "Reunir documentos", status: "completed", completed_at: "2026-12-01T12:00:00Z" }),
];
const context = recommendationContext(examples, new Map([["list-work", "Trabalho"]]), asOf);
assert.deepEqual(Array.from(context.candidates, c => c.task.id), ["overdue", "soon", "undated"]);
assert.deepEqual(Array.from(context.candidates, c => c.evidence.daysToDue), [-1, 1, null]);
assert.equal(context.candidates[2].evidence.parentTitle, "Enviar contrato");
assert.match(context.blocked[0].dependency, /jurídico/);
const exampleInput = buildWeeklyAiInputSummary({ tasks: examples, events: [], taskLists, categories, syncRuns: [], priorSummaries: [], profile: null, connection: null }, "2026-11-30", "2026-12-06");
const responseBody = {
  items: context.candidates.map(({ evidence }) => ({ ref: evidence.ref, reason: "Revisar o compromisso registrado.", firstStep: evidence.notes, missingInfo: null })),
  uncertainties: [],
};
let requests = 0;
let lastUrl, lastOptions;
fetchFixture = async (url, options) => {
  requests++;
  lastUrl = url;
  lastOptions = options;
  return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(responseBody) }] } }] });
};
const generated = await requestGeminiWeeklyAnalysis(exampleInput, context, asOf);
assert.equal(generated.error, null);
assert.equal(requests, 1);
assert.ok(!lastUrl.includes(env.GEMINI_API_KEY), "the API key must not be in URLs");
assert.equal(lastOptions.headers["x-goog-api-key"], env.GEMINI_API_KEY);
const body = JSON.parse(lastOptions.body);
assert.equal(body.generationConfig.responseMimeType, "application/json");
assert.equal(body.generationConfig.thinkingConfig, undefined, "Gemini 3.x does not receive the legacy thinking budget");
const evidence = JSON.parse(body.contents[0].parts[0].text);
assert.equal(evidence.historico_concluidas[0].titulo, "Reunir documentos");
assert.equal(evidence.candidatas[0].notes, "Usar a planilha revisada.");
assert.equal(evidence.candidatas.some(item => ["Reunir documentos", "Enviar contrato"].includes(item.title)), false);
assert.equal(generated.data.items[0].href, "https://tasks.google.com/task/budget");
assert.equal(generated.data.items[1].href, "?task=soon");
assert.match(generated.data.items[2].missingInfo, /Prazo/);
assert.match(generated.data.uncertainties.join(" "), /jurídico/);
assert.deepEqual(readWeeklyRecommendations({ recommendations: generated.data }), generated.data);
assert.equal(readWeeklyRecommendations({ summary_text: "revisão antiga" }), null);
const tampered = structuredClone(generated.data);
tampered.items[0].href = "https://tasks.google.com.attacker.test/task/budget";
assert.equal(readWeeklyRecommendations({ recommendations: tampered }).items[0].href, "?task=overdue");
for (const refs of [["T1", "T1", "T3"], ["T1", "T2", "inventada"], ["T1"]]) {
  assert.equal(resolveRecommendations(JSON.stringify({ items: refs.map(ref => ({ ...responseBody.items[0], ref })), uncertainties: [] }), context, asOf), null);
}
const unlocked = fixture("released", { title: "Protocolar dossiê", notes: 'Depende de "Reunir documentos".' });
assert.equal(recommendationContext([...examples, unlocked], new Map(), asOf).candidates.some(c => c.task.id === unlocked.id), true);

// Exercise the full service against an owner-scoped, read-only fixture. Only the review itself can be saved.
let storedSummary = null;
let saves = 0;
let fullSync = null;
const simulatedClient = {
  from(table) {
    const records = { routine_tasks: examples, routine_task_lists: taskLists, routine_categories: categories };
    const rows = records[table] ?? [];
    const query = {
      select: () => query, eq: () => query, lt: () => query, gte: () => query, lte: () => query, order: () => query, limit: () => query,
      range: async () => ({ data: rows, count: rows.length, error: null }),
      maybeSingle: async () => ({ data: table === "routine_ai_summaries" ? storedSummary : table === "routine_sync_runs" ? fullSync : null, error: null }),
      then: (resolve) => resolve({ data: rows, error: null }),
      upsert(value) {
        assert.equal(table, "routine_ai_summaries");
        storedSummary = value;
        saves++;
        return query;
      },
      single: async () => ({ data: storedSummary, error: null }),
    };
    return query;
  },
};
const generate = (automatic) => generateWeeklyAiAnalysis(simulatedClient, "user-1", "2026-11-30", "2026-12-06", automatic);
assert.equal((await generate(true)).error, null);
assert.equal((await generate(true)).error, null);
assert.equal(requests, 2, "second automatic opening must use the stored analysis");
assert.equal(saves, 1);
const saved = JSON.stringify(storedSummary);
assert.ok(Number.isFinite(Date.parse(storedSummary.updated_at)));
const goodRun = { id: "full-1", status: "success", started_at: "2026-12-02T12:00:00Z", finished_at: "2026-12-02T12:05:00Z", tasks_seen: 1 };
const snapshot = [examples[0], { ...examples[1], last_seen_at: "2026-12-02T12:03:00Z" }, examples[4]];
assert.deepEqual(Array.from(tasksForLastFullSync(snapshot, goodRun), task => task.id), ["soon", "done"]);
assert.equal(tasksForLastFullSync(snapshot, null), snapshot, "legacy snapshots remain available until a completed full sync exists");
for (const run of [{ ...goodRun, tasks_seen: 0 }, goodRun]) {
  fullSync = run;
  const empty = await generate(false);
  assert.match(empty.notice, /Nenhuma tarefa aberta/);
  assert.equal(empty.data, null);
  assert.equal(requests, 2, "no Gemini call when the full sync confirms no eligible open tasks");
  assert.equal(saves, 1, "keep the previous review as history");
}
fullSync = { ...goodRun, status: "failed" };
assert.equal((await loadLastFullSync(simulatedClient, "user-1")).data, null);
fullSync = null;
fetchFixture = async () => Response.json({ error: { message: "sensitive fixture text", details: [{ reason: "API_KEY_INVALID" }] } }, { status: 400 });
const revoked = await generate(false);
assert.match(revoked.error.message, /recusou a chave/);
assert.ok(!JSON.stringify(revoked).includes("sensitive fixture text"));
delete env.GEMINI_API_KEY;
assert.match((await generate(false)).error.message, /GEMINI_API_KEY/);
assert.equal(JSON.stringify(storedSummary), saved, "failure must preserve the last successful review");
assert.equal(saves, 1);

const historic = Array.from({ length: 1003 }, (_, i) => fixture("page-" + i, { confirmed_category_id: "manually-picked" }));
const byGoogle = new Map(historic.map(item => [item.google_task_id, item]));
const batches = [], pages = [];
let savedSnapshots;
const syncClient = { from(table) {
  let selected = [];
  const query = {
    select: () => query, order: () => query, eq: () => query,
    range: async (from, to) => { pages.push(from); return { data: historic.slice(from, to + 1), count: historic.length, error: null }; },
    upsert(rows) {
      assert.equal(table, "routine_tasks");
      batches.push(rows.length);
      assert.ok(rows.every(row => !("confirmed_category_id" in row)), "sync must not write the manually confirmed category");
      selected = rows.map(row => byGoogle.get(row.google_task_id));
      return query;
    },
    then: resolve => resolve({ data: selected, error: null }),
    insert: async rows => { assert.equal(table, "routine_task_snapshots"); savedSnapshots = rows; return { error: null }; },
  };
  return query;
} };
const batchResult = await upsertTasksAndEvents(syncClient, "user-1", historic.map(item => ({
  list: { id: "list-work", google_task_list_id: "list-work", title: "Trabalho", is_priority_queue: false },
  payload: { id: item.google_task_id, title: item.title, status: item.status },
})), [], "sync-complete");
assert.equal(batchResult.error, null);
assert.equal(batchResult.data.createdTasks, 0);
assert.deepEqual(pages, [0, 500, 1000]);
assert.deepEqual(batches, [500, 500, 3]);
assert.equal(savedSnapshots.length, 1003);
assert.equal(savedSnapshots.at(-1).confirmed_category_id, "manually-picked");

console.log("Weekly review baseline, task priorities, provider errors and cache validation passed.");

function task(overrides) {
  return {
    id: overrides.id,
    user_id: "user-1",
    google_task_id: overrides.google_task_id,
    google_task_list_id: overrides.google_task_list_id,
    routine_task_list_id: null,
    title: overrides.title ?? taskTitle(overrides.id),
    notes: null,
    status: overrides.status ?? "needsAction",
    due_date: overrides.due_date ?? null,
    completed_at: overrides.completed_at ?? null,
    updated_at_google: overrides.updated_at_google ?? null,
    last_seen_at: "2026-06-20T09:00:00.000Z",
    detected_category_id: null,
    confirmed_category_id: overrides.confirmed_category_id ?? null,
    parent_google_task_id: null,
    position: null,
    is_hidden: false,
    raw_json: {},
    created_at: "2026-06-20T09:00:00.000Z",
    updated_at: "2026-06-20T09:00:00.000Z",
  };
}

function event(overrides) {
  return {
    id: overrides.id,
    user_id: "user-1",
    routine_task_id: null,
    google_task_id: overrides.google_task_id,
    event_type: overrides.event_type,
    previous_value: overrides.previous_value ?? null,
    new_value: overrides.new_value ?? null,
    event_at: overrides.event_at,
    metadata: overrides.metadata ?? {},
    sync_run_id: overrides.sync_run_id ?? null,
    event_signature: null,
    created_at: overrides.event_at,
  };
}

function list(overrides) {
  return {
    id: overrides.id,
    user_id: "user-1",
    google_task_list_id: overrides.id,
    title: overrides.title,
    is_priority_queue: overrides.is_priority_queue,
    updated_at_google: "2026-06-20T09:00:00.000Z",
    last_seen_at: "2026-06-20T09:00:00.000Z",
    raw_json: {},
    created_at: "2026-06-20T09:00:00.000Z",
    updated_at: "2026-06-20T09:00:00.000Z",
  };
}

function category(overrides) {
  return {
    id: overrides.id,
    user_id: "user-1",
    name: overrides.name,
    color: null,
    is_default: false,
    created_at: "2026-06-20T09:00:00.000Z",
    updated_at: "2026-06-20T09:00:00.000Z",
  };
}

function taskTitle(id) {
  switch (id) {
    case "task-inherited":
      return "Tarefa herdada";
    case "task-moved":
      return "Tarefa movida";
    case "task-completed":
      return "Tarefa concluída";
    case "task-overdue":
      return "Tarefa vencida";
    default:
      return id;
  }
}
