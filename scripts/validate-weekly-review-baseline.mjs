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
    URL, URLSearchParams, Buffer, AbortSignal, Response, ReadableStream, TextEncoder, TextDecoder, console, process: { env }, fetch: (...args) => fetchFixture(...args),
  }, { filename })(localRequire, loaded, loaded.exports);
  moduleCache.set(name, loaded.exports);
  return loaded.exports;
}

const { buildWeeklyDerivedData } = loadModule("features/weekly-review/derived");
const { buildWeeklyAiInputSummary, requestGeminiWeeklyAnalysis, generateWeeklyAiAnalysis } = loadModule("features/weekly-review/ai-analysis");
const { recommendationContext, resolveRecommendations, readWeeklyRecommendations, visibleRecommendations, sameWaitingContext } = loadModule("features/weekly-review/recommendations");
const { createProgressResponse, readProgressResponse, ProgressError } = loadModule("features/weekly-review/progress-stream");
const { loadLastFullSync, tasksForLastFullSync, loadReviewTasks, saveTaskWaitingReason } = loadModule("features/weekly-review/queries");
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
  waiting: [],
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
assert.match(generated.data.waiting[0].dependency, /jurídico/);
assert.deepEqual(readWeeklyRecommendations({ recommendations: generated.data }), generated.data);
const legacy = { ...generated.data, waiting: undefined };
assert.equal(readWeeklyRecommendations({ recommendations: legacy }), null);
assert.ok(readWeeklyRecommendations({ recommendations: legacy }, true), "legacy analysis stays visible while being refreshed");
assert.equal(readWeeklyRecommendations({ summary_text: "revisão antiga" }), null);
const tampered = structuredClone(generated.data);
tampered.items[0].href = "https://tasks.google.com.attacker.test/task/budget";
assert.equal(readWeeklyRecommendations({ recommendations: tampered }).items[0].href, "?task=overdue");
for (const refs of [["T1", "T1", "T3"], ["T1", "T2", "inventada"], ["T1"]]) {
  assert.equal(resolveRecommendations(JSON.stringify({ items: refs.map(ref => ({ ...responseBody.items[0], ref })), waiting: [], uncertainties: [] }), context, asOf), null);
}
const unlocked = fixture("released", { title: "Protocolar dossiê", notes: 'Depende de "Reunir documentos".' });
assert.equal(recommendationContext([...examples, unlocked], new Map(), asOf).candidates.some(c => c.task.id === unlocked.id), true);
const reopened = examples.map(item => item.id === "done" ? { ...item, status: "needsAction", completed_at: null } : item);
assert.ok(recommendationContext([...reopened, unlocked], new Map(), asOf).blocked.some(item => item.taskId === unlocked.id));
const dda = fixture("dda", { title: "Revisitar consulta DDA", notes: "Pausado em 13/11/2026. Objetivo: apenas consultar. Quando retomar: revisar o acesso.", due_date: "2026-11-14" });
const grades = fixture("grades", { title: "Notas medio", notes: null, hub_waiting_reason: "Aguardando a entrega dos alunos" });
const future = fixture("future", { title: "Preparar documentação", due_date: "2026-12-30" });
const gated = fixture("gated", { title: "Revisar protocolo", notes: "Retomar em 10/12/2026." });
const waits = recommendationContext([dda, grades, future, gated], new Map(), asOf);
assert.deepEqual(Array.from(waits.candidates, c => c.task.id), ["future"]);
assert.deepEqual(Array.from(waits.blocked, b => [b.taskId, b.source]), [["dda", "google"], ["grades", "hub"], ["gated", "google"]]);
assert.ok(recommendationContext([gated], new Map(), "2026-12-10").candidates.length);
const gradesAnalysis = { ...generated.data, waiting: [waits.blocked[1]] };
assert.equal(sameWaitingContext(gradesAnalysis, [grades]), true);
assert.equal(sameWaitingContext(gradesAnalysis, [{ ...grades, hub_waiting_reason: null }]), false);
const noteLog = [];
const waitingStore = { from(table) {
  const filters = new Map();
  const query = {
    select: () => query, order: () => query,
    eq(field, value) { filters.set(field, value); return query; },
    range: async (from, to) => {
      assert.equal(filters.get("user_id"), grades.user_id);
      if (table === "routine_task_events") assert.equal(filters.get("event_type"), "HUB_WAITING_REASON");
      const rows = table === "routine_tasks" ? [{ ...grades, hub_waiting_reason: undefined }] : noteLog;
      return { data: rows.slice(from, to + 1), count: rows.length, error: null };
    },
    insert: async value => {
      assert.equal(table, "routine_task_events");
      assert.equal(value.user_id, grades.user_id);
      assert.equal(value.routine_task_id, grades.id);
      noteLog.push(value);
      return { error: null };
    },
  };
  return query;
} };
const readGrades = async () => (await loadReviewTasks(waitingStore, grades.user_id)).data[0];
for (const reason of [grades.hub_waiting_reason, grades.hub_waiting_reason, ""]) {
  assert.equal((await saveTaskWaitingReason(waitingStore, grades.user_id, await readGrades(), reason)).error, null);
  const loaded = await readGrades();
  assert.equal(loaded.hub_waiting_reason, reason || null);
  assert.equal(loaded.notes, null, "local context must preserve the Google notes");
  assert.equal(recommendationContext([loaded], new Map(), asOf).blocked.length, reason ? 1 : 0);
}
assert.equal(noteLog.length, 2, "preserve both changes and avoid duplicate saves");
const changes = [dda, grades, ...examples.map(item => item.id === "overdue" ? { ...item, status: "completed", completed_at: "2026-12-02T17:00:00Z" } : item)];
assert.equal(visibleRecommendations(generated.data, changes, asOf).items.some(item => item.taskId === "overdue"), false);
assert.ok(visibleRecommendations(generated.data, changes, asOf).waiting.some(item => item.taskId === "grades"));
const semantic = fixture("semantic", { title: "Corrigir relatório", notes: "Só consigo iniciar quando o cliente entregar o arquivo." });
const semanticContext = recommendationContext([semantic], new Map(), asOf);
const semanticAnswer = { items: [], uncertainties: [], waiting: [{ ref: "T1", evidence: semantic.notes }] };
assert.equal(resolveRecommendations(JSON.stringify(semanticAnswer), semanticContext, asOf).waiting[0].source, "analysis");
assert.equal(resolveRecommendations(JSON.stringify({ ...semanticAnswer, waiting: [{ ref: "T1", evidence: "Inventada" }] }), semanticContext, asOf), null);
assert.equal(resolveRecommendations(JSON.stringify({ ...semanticAnswer, items: [responseBody.items[0]] }), semanticContext, asOf), null);
const mixedContext = recommendationContext([...examples, semantic], new Map(), asOf);
const semanticRef = mixedContext.candidates.find(candidate => candidate.task.id === semantic.id).evidence.ref;
const mixedItems = context.candidates.map(({ task }, index) => ({
  ...responseBody.items[index], ref: mixedContext.candidates.find(candidate => candidate.task.id === task.id).evidence.ref,
}));
const verifiedWait = { ref: semanticRef, evidence: semantic.notes };
const mixedAnswer = { items: mixedItems, waiting: [null, "depende do cliente", { ref: "desconhecida", evidence: "inventada" }, verifiedWait, verifiedWait], uncertainties: [] };
const resolveMixed = (overrides = {}) => resolveRecommendations(JSON.stringify({ ...mixedAnswer, ...overrides }), mixedContext, asOf);
const partial = resolveMixed();
assert.deepEqual(Array.from(partial.items, item => item.taskId), ["overdue", "soon", "undated"]);
assert.equal(partial.waiting.filter(item => item.taskId === semantic.id).length, 1);
assert.ok(partial.waiting.some(item => item.taskId === "blocked"), "explicit waits survive a malformed optional model wait");
assert.ok(!JSON.stringify(partial).includes("inventada"));
assert.ok(resolveMixed({ waiting: "descrição livre sem referência" }).items.length === 3);
assert.ok(resolveMixed({ waiting: undefined }).items.length === 3);
const conflicting = { ref: mixedItems[0].ref, evidence: "trecho inexistente" };
for (const wait of [conflicting, { ref: conflicting.ref, evidence: examples[0].notes }, conflicting.ref + " está aguardando"]) {
  const result = resolveMixed({ waiting: [wait] });
  assert.deepEqual(Array.from(result.items, item => item.taskId), ["soon", "undated"]);
  assert.match(result.uncertainties.join(" "), /retiradas das ações/);
}
assert.equal(resolveMixed({ waiting: mixedItems.map(item => ({ ref: item.ref, evidence: "inventada" })) }), null);
assert.equal(resolveMixed({ items: [{ ...mixedItems[0], ref: "inventado" }, ...mixedItems.slice(1)] }), null);
assert.equal(resolveMixed({ items: [{ ...mixedItems[0], reason: "" }, ...mixedItems.slice(1)], waiting: [conflicting] }), null);
assert.equal(resolveMixed({ items: [mixedItems[0], mixedItems[0], mixedItems[2]], waiting: [conflicting] }), null);
assert.ok(!resolveMixed({ waiting: [{ ...verifiedWait, evidence: semantic.notes.toUpperCase() }] }).waiting.some(item => item.taskId === semantic.id), "a model wait must quote the source literally");

const streamStages = [];
const streamed = createProgressResponse(async report => { report("Lendo"); report("Verificando referências"); return { saved: true }; });
assert.equal((await readProgressResponse(streamed, stage => streamStages.push(stage))).saved, true);
assert.deepEqual(streamStages, ["Lendo", "Verificando referências"]);
const unicodeFrames = new TextEncoder().encode('{"type":"progress","progress":"Ação"}\n{"type":"result","result":true}');
const chunks = new Response(new ReadableStream({ start(controller) {
  for (const byte of unicodeFrames) controller.enqueue(Uint8Array.of(byte));
  controller.close();
} }), { headers: { "content-type": "application/x-ndjson" } });
const unicodeStages = [];
assert.equal(await readProgressResponse(chunks, stage => unicodeStages.push(stage)), true);
assert.deepEqual(unicodeStages, ["Ação"]);
let notifyAfterCancel;
let finishAfterCancel;
const abandoned = createProgressResponse(notify => new Promise(resolve => {
  notifyAfterCancel = notify;
  finishAfterCancel = resolve;
}));
await abandoned.body.cancel();
assert.doesNotThrow(() => notifyAfterCancel("late"));
finishAfterCancel(true);
assert.equal((await readProgressResponse(Response.json({ saved: true }), () => {})).saved, true);
await assert.rejects(readProgressResponse(Response.json({ error: "Sessão expirada" }, { status: 401 }), () => {}), /Sessão expirada/);
const truncated = new Response('{"type":"progress","progress":"reading"}\n', { headers: { "content-type": "application/x-ndjson" } });
await assert.rejects(readProgressResponse(truncated, () => {}), /antes de confirmar/);
await assert.rejects(readProgressResponse(createProgressResponse(async () => { throw new ProgressError("Já em andamento"); }), () => {}), /Já em andamento/);
await assert.rejects(readProgressResponse(createProgressResponse(async () => { throw new Error("detalhes privados"); }), () => {}), /Não foi possível concluir a operação/);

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
const generate = (automatic, notify) => generateWeeklyAiAnalysis(simulatedClient, "user-1", "2026-11-30", "2026-12-06", automatic, notify);
const stages = [];
assert.equal((await generate(true, stage => stages.push(stage))).error, null);
assert.deepEqual(stages, ["reading", "consulting", "checking", "saving"]);
const cacheStages = [];
assert.equal((await generate(true, stage => cacheStages.push(stage))).error, null);
assert.deepEqual(cacheStages, ["reading"]);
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
fetchFixture = async () => Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{
  text: JSON.stringify({ ...responseBody, waiting: responseBody.items.map(item => ({ ref: item.ref, evidence: "não consta nas notas" })) }),
}] } }] });
const contradicted = await generate(false);
assert.match(contradicted.error.message, /referências válidas e sem contradições/);
assert.equal(JSON.stringify(storedSummary), saved, "an unconfirmed ranking must preserve the saved review");
assert.equal(saves, 1);
for (const [content, valid] of [[JSON.stringify(responseBody), true], ['{"items":[', false]]) {
  fetchFixture = async () => Response.json({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: content }] } }] });
  const result = await requestGeminiWeeklyAnalysis(exampleInput, context, asOf);
  if (valid) assert.deepEqual(result.data, generated.data);
  else assert.match(result.error.message, /limite de saída/);
}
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

// Exercise persistence across two complete/reopen cycles and a retry from the same baseline.
const lifecycleList = { id: "local-list", google_task_list_id: "external-list", title: "Projetos", is_priority_queue: false };
let storedTask = task({ id: "local-task", google_task_id: "external-task", google_task_list_id: lifecycleList.google_task_list_id, title: "Entrega" });
const recordedEvents = new Map();
const lifecycleClient = { from(table) {
  let data = [];
  const query = {
    select: () => query, order: () => query, eq: () => query,
    range: async () => ({ data: [storedTask], count: 1, error: null }),
    insert() { assert.equal(table, "routine_task_snapshots"); return query; },
    upsert(rows, options) {
      if (table === "routine_tasks") {
        storedTask = { ...storedTask, ...rows[0] };
        data = [storedTask];
      } else {
        assert.equal(table, "routine_task_events");
        assert.equal(options.onConflict, "user_id,event_signature");
        assert.equal(options.ignoreDuplicates, true);
        for (const event of rows) {
          if (recordedEvents.has(event.event_signature)) continue;
          recordedEvents.set(event.event_signature, event);
          data.push({ id: event.event_signature });
        }
      }
      return query;
    },
    then: resolve => resolve({ data, error: null }),
  };
  return query;
} };
const observe = async (payload, runId) => {
  const result = await upsertTasksAndEvents(lifecycleClient, "user-1", [{
    list: lifecycleList, payload: { id: "external-task", title: "Entrega", ...payload },
  }], [], runId);
  assert.equal(result.error, null);
  return result.data.eventsCreated;
};
const day = (number) => `2026-11-${String(number).padStart(2, "0")}T15:00:00Z`;
const originalBaseline = storedTask;
const firstDelivery = { status: "completed", completed: day(1), updated: day(2) };
assert.equal(await observe(firstDelivery, "run-a"), 1);
storedTask = originalBaseline;
assert.equal(await observe(firstDelivery, "retry-a"), 0);
assert.equal(await observe({ status: "needsAction", updated: day(3) }, "run-b"), 1);
assert.equal(await observe({ status: "completed", completed: day(4), updated: day(5) }, "run-c"), 1);
assert.equal(await observe({ status: "needsAction", updated: day(6) }, "run-d"), 1);
assert.deepEqual([...recordedEvents.values()].map(e => e.event_type), ["COMPLETED", "REOPENED", "COMPLETED", "REOPENED"]);
assert.deepEqual([...recordedEvents.values()].filter(e => e.event_type === "COMPLETED").map(e => [e.event_at, e.metadata.time_source]),
  [[day(1), "google_completed"], [day(4), "google_completed"]]);
assert.deepEqual([...recordedEvents.values()].filter(e => e.event_type === "REOPENED").map(e => [e.previous_value.completed_at, e.metadata.time_source]),
  [[day(1), "sync_observation"], [day(4), "sync_observation"]]);
const observedAfter = Date.now();
assert.equal(await observe({ status: "completed", updated: day(7) }, "run-e"), 1);
const uncertain = [...recordedEvents.values()].at(-1);
assert.equal(uncertain.new_value.completed_at, null);
assert.equal(uncertain.metadata.time_source, "sync_observation");
assert.equal(uncertain.event_at, uncertain.metadata.observed_at);
assert.ok(Date.parse(uncertain.event_at) >= observedAfter && Date.parse(uncertain.event_at) <= Date.now());
// The API may omit both timestamps. The previous observed state distinguishes genuine later cycles.
for (let cycle = 0; cycle < 2; cycle++) {
  for (const status of ["needsAction", "completed"]) {
    storedTask = { ...storedTask, last_seen_at: day(8 + recordedEvents.size) };
    const beforeRetry = storedTask;
    assert.equal(await observe({ status }, "undated-" + cycle + status), 1);
    storedTask = beforeRetry;
    assert.equal(await observe({ status }, "retry-undated-" + cycle + status), 0);
  }
}

const { syncGoogleTasksForUser } = loadModule("features/weekly-review/sync");
const { syncProgressPercent } = loadModule("features/weekly-review/sync-progress");
const { encryptToken } = loadModule("features/weekly-review/google-tasks-auth");
env.GOOGLE_TASKS_TOKEN_ENCRYPTION_KEY = "test-only";
const connection = { status: "connected", encrypted_access_token: encryptToken("test-only"), token_expires_at: "2099-01-01T00:00:00Z" };
const officialLists = [{ id: "a", title: "Primeira" }, { id: "b", title: "Segunda" }];
const progressEvents = [], writtenRuns = [], requestsSeen = [];
let failPage = false;
fetchFixture = async (input, options) => {
  const url = new URL(input);
  assert.ok(!options.method || options.method === "GET");
  const page = url.searchParams.get("pageToken");
  requestsSeen.push([url.pathname, page]);
  if (url.pathname.endsWith("/@me/lists")) {
    return Response.json(page ? { items: officialLists.slice(1) } : { items: officialLists.slice(0, 1), nextPageToken: "list-page-2" });
  }
  if (url.pathname.endsWith("/a/tasks")) {
    assert.equal(progressEvents.at(-1).processedLists, 0, "do not count a list before its last page succeeds");
    if (page && failPage) return Response.json({}, { status: 503 });
    return Response.json(page ? {} : { nextPageToken: "task-page-2" });
  }
  assert.ok(url.pathname.endsWith("/b/tasks"));
  assert.equal(progressEvents.at(-1).processedLists, 1);
  return Response.json({});
};
const progressClient = { from(table) {
  let data = [];
  const query = {
    select: () => query, eq: () => query, gte: () => query, lte: () => query, order: () => query,
    maybeSingle: async () => ({ data: connection, error: null }),
    update(patch) {
      if (table === "routine_sync_runs") writtenRuns.push(patch.status);
      return query;
    },
    insert: () => query,
    upsert(rows) {
      if (table === "routine_task_lists") data = rows.map(row => ({ ...row, id: row.google_task_list_id }));
      return query;
    },
    range: async () => ({ data: [], count: 0, error: null }),
    then: resolve => resolve({ data, error: null }),
  };
  return query;
} };
const synchronize = () => syncGoogleTasksForUser(progressClient, "user-1", { syncRunId: "run-1", onProgress: value => progressEvents.push(value) });
assert.equal((await synchronize()).data.listsRead, 2);
assert.equal(requestsSeen.length, 5, "two list pages and three task pages");
assert.deepEqual(writtenRuns, ["success"]);
assert.deepEqual(progressEvents.map(p => [p.stage, p.processedLists, p.totalLists]), [
  ["reading", 0, 2], ["reading", 1, 2], ["reading", 2, 2], ["saving", 2, 2],
]);
for (const progress of progressEvents) assert.ok(syncProgressPercent(progress) < 100);
assert.equal(syncProgressPercent({ stage: "discovering", totalLists: null, processedLists: 0 }), null);
for (const totalLists of [0, 2, 1001]) {
  assert.ok(syncProgressPercent({ stage: "refreshing", processedLists: totalLists, totalLists }) < 100);
  assert.equal(syncProgressPercent({ stage: "visible", processedLists: totalLists, totalLists }), 100);
}
failPage = true;
progressEvents.length = 0;
assert.ok((await synchronize()).error);
assert.deepEqual(progressEvents.map(p => [p.stage, p.processedLists]), [["reading", 0]]);
assert.deepEqual(writtenRuns, ["success", "failed"]);
const { fetchGoogleTaskLists, fetchGoogleTasks } = loadModule("features/weekly-review/google-tasks-api");
for (const readPages of [() => fetchGoogleTaskLists("test-only"), () => fetchGoogleTasks("test-only", "a")]) {
  fetchFixture = async () => new Response("Página incompleta");
  assert.match((await readPages()).error, /página.*inválida/);
  let calls = 0;
  fetchFixture = async () => {
    assert.ok(++calls <= 2, "stop on repeated token");
    return Response.json({ nextPageToken: "same-token" });
  };
  assert.match((await readPages()).error, /paginação inconsistente/);
  assert.equal(calls, 2);
}

console.log("Weekly review baseline, task priorities, provider errors, cache and sync progress validation passed.");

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
