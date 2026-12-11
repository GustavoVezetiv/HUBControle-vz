import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function load(name) {
  const file = resolve("src", name + ".ts");
  const script = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${script}\n})`, { URL, Date, Intl }, { filename: file })(
    specifier => load(specifier.replace(/^@\//, "")), loaded, loaded.exports,
  );
  return loaded.exports;
}

const { retrospectiveRange, retrospectiveEvidence } = load("features/weekly-review/retrospective");
const { visitRetrospectivePages, loadRetrospective } = load("features/weekly-review/retrospective-queries");
const date = day => `2026-12-0${day}T13:00:00Z`;
const now = new Date(date(7));
const period = retrospectiveRange("7d", now);
const run = { started_at: date(6), finished_at: "2026-12-06T13:03:00Z", tasks_seen: 32 };
const lists = [{ google_task_list_id: "l", title: "Escola" }];
function task(id, overrides) {
  return { id, google_task_id: id, google_task_list_id: "l", title: "Tarefa " + id,
    status: "needsAction", raw_json: { webViewLink: "https://tasks.google.com/task/" + id },
    updated_at_google: "2026-11-01T12:00:00Z", last_seen_at: "2026-12-06T13:01:00Z", ...overrides };
}
function snapshot(id, when, completed) {
  return { routine_task_id: id, google_task_id: id, google_task_list_id: "l", title: "Tarefa " + id,
    status: completed ? "completed" : "needsAction", snapshot_at: when, completed_at: completed };
}

test("seven local calendar days and complete calendar-month windows in Cuiabá", () => {
  const anchor = new Date("2026-12-03T01:59:00Z");
  for (const [period, expected] of Object.entries({ "7d": "2026-11-26", "1m": "2026-11-03", "3m": "2026-09-03", "9m": "2026-03-03", "1y": "2025-12-03" })) {
    const range = retrospectiveRange(period, anchor);
    assert.equal(range.from, expected + "T04:00:00.000Z");
    assert.equal(range.lastDay, "2026-12-02");
    assert.equal(range.until, anchor.toISOString());
  }
  assert.equal(retrospectiveRange("1m", new Date("2024-03-31T13:00:00Z")).firstDay, "2024-03-01");
});

test("original completion timestamps, reopens, repeated snapshots and re-completion", () => {
  const tasks = [task("reopened"), task("twice", { status: "completed", completed_at: date(5) }),
    task("old", { status: "completed", completed_at: "2026-11-05T12:00:00Z" }), task("unknown", { status: "completed" })];
  const evidence = retrospectiveEvidence(period, tasks, lists);
  evidence.snapshot(snapshot("reopened", date(3), date(1)));
  evidence.snapshot(snapshot("reopened", date(4), date(1)));
  evidence.snapshot(snapshot("reopened", date(5), null));
  evidence.snapshot(snapshot("twice", date(2), date(1)));
  evidence.snapshot(snapshot("twice", date(3), null));
  evidence.snapshot(snapshot("twice", date(6), date(5)));
  evidence.change({ google_task_id: "reopened", event_type: "REOPENED", event_at: date(5), previous_value: { completed_at: date(1) } });
  evidence.change({ google_task_id: "old", event_type: "COMPLETED", event_at: date(4), new_value: { status: "completed" } });
  evidence.change({ google_task_id: "unknown", event_type: "COMPLETED", event_at: date(6), new_value: { completed_at: null } });
  const report = evidence.finish(run, [run]);
  assert.equal(report.cycles, 3);
  assert.equal(report.deliveries.length, 2);
  assert.equal(report.deliveries[0].cycles, 2);
  assert.equal(report.deliveries[0].at, date(5));
  const reopened = report.deliveries.find(row => row.id === "reopened");
  assert.equal(reopened.at, date(1));
  assert.equal(reopened.openAgain, true);
  assert.equal(reopened.href, "https://tasks.google.com/task/reopened");
  assert.equal(report.reopened.length, 2);
  assert.equal(report.stalled.length, 0);
});

test("stale tasks require a recent completed sync; evidence separates waits and project changes", () => {
  const tasks = [task("available", {}), task("blocked", { hub_waiting_reason: "Entregas dos alunos" }),
    task("missing", { last_seen_at: date(1) }), task("changed", { parent_google_task_id: "available" })];
  const evidence = retrospectiveEvidence(period, tasks, lists);
  const change = { google_task_id: "changed", event_type: "NOTES_CHANGED", event_at: date(3), previous_value: null, new_value: "nota" };
  evidence.change(change);
  evidence.change({ ...change, google_task_id: "blocked", event_type: "HUB_WAITING_REASON" });
  const before = "2026-11-01T13:03:00Z";
  const staleRun = { ...run, started_at: before, finished_at: before };
  assert.equal(evidence.finish(staleRun, [staleRun]).coverage.stalledKnown, false);
  const report = evidence.finish(run, [staleRun, run]);
  assert.equal(report.projects[0].name, "Tarefa-pai · Tarefa available");
  assert.equal(report.projects[0].changes, 1);
  assert.equal(report.stalled.length, 2);
  assert.equal(report.stalled.find(task => task.id === "blocked").dependency, "Entregas dos alunos");
  assert.equal(report.stalled.find(task => task.id === "available").dependency, null);
  assert.equal(report.coverage.since, new Date(before).toISOString());
  assert.equal(report.coverage.completeReads, 1);
});

test("reads more than 500 rows and rejects truncated or concurrently changed scans", async () => {
  const all = Array.from({ length: 1201 }, (_, i) => i);
  const seen = [];
  const query = (from, to) => ({ data: all.slice(from, to + 1), count: all.length, error: null });
  await visitRetrospectivePages(query, row => seen.push(row));
  assert.deepEqual(seen, all);
  await assert.rejects(visitRetrospectivePages((from, to) => ({ ...query(from, to), data: all.slice(from, Math.min(to + 1, from + 300)) }), () => {}), /incompleta/);
  await assert.rejects(visitRetrospectivePages((from, to) => ({ ...query(from, to), count: from ? 1200 : 1201 }), () => {}), /incompleta/);
});

test("three pages may finish backwards but are consumed in order before requesting the next batch", async () => {
  const all = Array.from({ length: 2651 }, (_, index) => index);
  const requested = [], finished = [], consumed = [];
  const release = new Map();
  const reading = visitRetrospectivePages(async (from, to) => {
    requested.push(from);
    if (from > 0 && from < 2000) await new Promise(resolve => release.set(from, resolve));
    finished.push(from);
    return { data: all.slice(from, to + 1), count: all.length, error: null };
  }, row => consumed.push(row));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requested, [0, 500, 1000, 1500]);
  release.get(1500)();
  release.get(1000)();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(consumed.length, 500);
  assert.deepEqual(finished, [0, 1500, 1000]);
  release.get(500)();
  await reading;
  assert.deepEqual(requested, [0, 500, 1000, 1500, 2000, 2500]);
  assert.deepEqual(consumed, all);
});

test("a concurrent insertion or abort discards the entire in-flight batch", async () => {
  const all = Array.from({ length: 2150 }, (_, index) => index);
  for (const failure of ["new row", "abort"]) {
    const consumed = [], requested = [];
    const controller = new AbortController();
    const reading = visitRetrospectivePages(async (from, to) => {
      requested.push(from);
      if (from === 1000) {
        await new Promise(resolve => setImmediate(resolve));
        if (failure === "abort") { controller.abort(); controller.signal.throwIfAborted(); }
        return { data: all.slice(from, to + 1), count: all.length + 1, error: null };
      }
      return { data: all.slice(from, to + 1), count: all.length, error: null };
    }, row => consumed.push(row));
    await assert.rejects(reading, failure === "abort" ? { name: "AbortError" } : /incompleta/);
    assert.equal(consumed.length, 500);
    assert.deepEqual(requested, [0, 500, 1000, 1500]);
  }
});

test("a task can advance two separate projects even when the lists have identical names", () => {
  const evidence = retrospectiveEvidence(period, [task("a", { google_task_list_id: "new" })], [
    { google_task_list_id: "old", title: "Projetos" }, { google_task_list_id: "new", title: "Projetos" },
  ]);
  evidence.snapshot({ ...snapshot("a", date(1), null), google_task_list_id: "old" });
  evidence.snapshot({ ...snapshot("a", date(5), null), google_task_list_id: "new" });
  evidence.change({ google_task_id: "a", event_type: "NOTES_CHANGED", event_at: date(2) });
  evidence.change({ google_task_id: "a", event_type: "MOVED_LIST", event_at: date(4), new_value: { google_task_list_id: "new" } }, date(5));
  const report = evidence.finish(run, [run]);
  assert.equal(report.projects.length, 2);
  assert.equal(report.projects[0].name, report.projects[1].name);
  assert.equal(new Set(report.projects.map(group => group.key)).size, 2);
  assert.ok(report.projects.every(group => group.changes === 1));
});

test("the report queries the selected window and preceding full snapshot, with owner-scoped pagination", async () => {
  const range = retrospectiveRange("7d");
  const at = minutes => new Date(Date.parse(range.from) + minutes * 60_000).toISOString();
  const owner = "current-user";
  const successful = (start, end) => ({ started_at: at(start), finished_at: at(end), status: "success", provider: "google_tasks", tasks_seen: 502 });
  const previous = successful(-12, -10), latest = successful(60, 65);
  const observations = Array.from({ length: 501 }, (_, i) => snapshot("g" + i, at(61), at(30)));
  const tables = {
    routine_sync_runs: [previous, latest],
    routine_task_lists: lists,
    routine_task_events: [
      { google_task_id: "g0", event_at: at(-120), event_type: "REOPENED" },
    ],
    routine_task_snapshots: [snapshot("old", at(-11), at(-500)), snapshot("old", at(61), null), ...observations],
  };
  const calls = [];
  const signal = new AbortController().signal;
  const client = { from(table) {
    let rows = tables[table].map((row, id) => ({ ...row, id, user_id: owner }));
    const orders = [];
    const scope = [];
    let offset = 0, to = 499;
    const select = {
      select() { return this; },
      eq(key, value) { scope.push([key, value]); rows = rows.filter(row => row[key] === value); return this; },
      lte(key, value) { rows = rows.filter(row => row[key] <= value); return this; },
      gte(key, value) { rows = rows.filter(row => row[key] >= value); return this; },
      in(key, values) { rows = rows.filter(row => values.includes(row[key])); return this; },
      order(key) { orders.push(key); return this; },
      range(from, limit) { offset = from; to = limit; return this; },
      abortSignal(actual) {
        assert.equal(actual, signal);
        assert.ok(scope.some(([key, value]) => key === "user_id" && value === owner));
        assert.equal(orders.at(-1), "id");
        calls.push([table, offset]);
        for (const key of [...orders].reverse()) rows.sort((a, b) => a[key] === b[key] ? 0 : a[key] < b[key] ? -1 : 1);
        return { data: rows.slice(offset, to + 1), count: rows.length, error: null };
      },
    };
    return select;
  } };
  const data = { tasks: [task("old", { last_seen_at: at(62) })], lastFullSync: { ...latest, id: 1 } };
  const report = await loadRetrospective(client, owner, data, "7d", signal);
  assert.equal(report.deliveries.length, 501);
  assert.equal(report.reopened.length, 1);
  assert.equal(report.reopened[0].id, "old");
  assert.ok(calls.some(([table, offset]) => table === "routine_task_snapshots" && offset === 500));
});
