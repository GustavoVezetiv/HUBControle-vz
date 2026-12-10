import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url), ts = require("typescript");
function harness(overrides = {}) {
  const cache = new Map();
  function load(file) {
    file = resolve(file);
    if (file in overrides) return overrides[file];
    if (cache.has(file)) return cache.get(file);
    const holder = { exports: {} }; cache.set(file, holder.exports);
    const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const local = name => name === "server-only" ? {} : name.startsWith("@/") ? load(resolve("src", name.slice(2) + ".ts")) :
      name.startsWith(".") ? load(resolve(dirname(file), name + ".ts")) : require(name);
    vm.runInThisContext("(function(require,module,exports){" + code + "\n})", { filename: file })(local, holder, holder.exports);
    return holder.exports;
  }
  return load;
}
const load = harness(), { buildReport, reportPeriod, validateReportFilters } = load("src/features/reports/analytics.ts");
const fixture = (key, fields) => ({
  key, id: key, module: "cards", description: key, merchant: "Loja", amountCents: 10000, outstandingCents: 0,
  incomeKind: "", expense: true, cash: 0, stage: "realized", origin: "manual", ownership: "personal",
  person: "Gustavo", category: "Alimentação", bank: "xp", account: "", card: "XP", cardLastFour: "1439",
  tags: ["Histórico"], type: "purchase", status: "posted", recurring: false,
  dates: { purchase: "2026-11-19", due: "2026-12-10" }, href: "/dashboard/cards", confidence: "confirmada", evidence: "", ...fields,
});
test("reports keep purchases, receipts, obligations, transfers and plans in their financial roles", () => {
  const rows = [
    fixture("purchase"), fixture("family", { ownership: "family" }), fixture("shared", { ownership: "shared" }),
    fixture("salary", { module: "income", expense: false, amountCents: 50000, cash: 50000, incomeKind: "real_income" }),
    fixture("receipt", { module: "income", expense: false, incomeKind: "reimbursement", cash: 10000 }),
    fixture("invoice", { module: "invoices", expense: false, cash: -15000 }),
    fixture("reference", { stage: "reference", expense: false }),
    fixture("planned", { module: "planned", stage: "planned" }),
    fixture("reimbursement", { module: "reimbursements", stage: "expected", expense: false, outstandingCents: 8000 }),
  ];
  const report = buildReport({ rows, warnings: [], identities: [], fetchedAt: "" }, {});
  assert.equal(report.metrics.personal, 10000);
  assert.equal(report.metrics.thirdParty, 10000);
  assert.equal(report.metrics.shared, 10000);
  assert.equal(report.metrics.receipts, 10000);
  assert.equal(report.metrics.realIncome, 50000);
  assert.equal(report.metrics.purchases, 3);
  assert.equal(report.metrics.netCash, 45000);
  assert.equal(report.metrics.pendingReimbursements, 8000);
  assert.equal(report.groups.merchant[0].expense, 30000);
});
test("temporal perspective, multiple filters and BRL bounds apply before pagination and export", () => {
  const rows = Array.from({ length: 1205 }, (_, i) => fixture(String(i), { amountCents: i === 1204 ? 44990 : 1 }));
  const filters = { basis: "due", start: "2026-12-01", end: "2026-12-31", banks: ["xp"], tags: ["Histórico"], amount: "R$ 449,90" };
  const report = buildReport({ rows, identities: [], warnings: [], fetchedAt: "" }, filters);
  assert.equal(report.count, 1); assert.equal(report.rows[0].key, "1204");
  const { reportExportRows } = load("src/features/reports/export.ts");
  assert.equal(reportExportRows(report)[0].Valor, 449.9);
  assert.equal(buildReport({ rows, identities: [], warnings: [], fetchedAt: "" }, { ...filters, basis: "purchase" }).count, 0);
  assert.throws(() => validateReportFilters({ start: "2026-02-31" }));
  assert.throws(() => validateReportFilters({ minAmount: "5", maxAmount: "1" }));
});
test("comparison uses selected calendar windows and identifies missing percentage bases", () => {
  const rows = [fixture("old", { dates: { purchase: "2026-10-05" } }), fixture("new", { amountCents: 15000, dates: { purchase: "2026-11-05" } })];
  const report = buildReport({ rows, identities: [], warnings: [], fetchedAt: "" }, { start: "2026-11-01", end: "2026-11-30", compareStart: "2026-10-01", compareEnd: "2026-10-31" });
  assert.equal(report.previous.delta.personal.absolute, 5000);
  assert.equal(report.previous.delta.personal.percent, 50);
  assert.equal(report.previous.delta.realIncome.percent, null);
  assert.equal(reportPeriod("today", new Date("2026-12-10T02:00:00Z")).start, "2026-12-09");
});
test("canonical source paginates every module, preserves manual responsibility and suppresses payment duplicates", async () => {
  const db = {
    people: [{ id: "mom", name: "Jackeline" }, { id: "gustavo", name: "Gustavo" }],
    categories: [{ id: "food", name: "Alimentação" }], credit_cards: [{ id: "xp", issuer: "XP", name: "XP" }],
    credit_card_invoices: [{ id: "invoice", credit_card_id: "xp", total_amount: 150, paid_amount: 50, due_date: "2026-12-10", reference_month: "2026-12-01", status: "partial" }],
    credit_card_transactions: [{ id: "purchase", credit_card_id: "xp", amount: 100, ownership_type: "personal", person_id: "gustavo", transaction_date: "2026-11-19" }],
    accounts_payable: [{ id: "pay", amount: 100, status: "paid", credit_card_transaction_id: "purchase" }],
    income_sources: [{ id: "own", amount: 500, status: "received", source_type: "own_transfer", inflow_kind: "real_income" }],
    import_rows: [{ target_entity_type: "credit_card_transactions", target_entity_id: "purchase", mapped_data: {
      source: "pluggy", institution: "xp", latest_raw: { creditCardMetadata: { cardNumber: "2348" } },
    } }],
    import_batches: [{ id: "assoc", mapping_config: { source: "hub_reports", kind: "card_identity", lastFour: "2348", institution: "xp",
      personId: "mom", modality: "credit_additional", ownership: "family", active: true } }],
  };
  const calls = [];
  const client = { from(table) {
    const q = { select() { return q; }, eq(field, value) { assert.equal(field, "user_id"); assert.equal(value, "owner"); return q; },
      order() { return q; }, range: async (from, to) => { calls.push(table); const rows = db[table] ?? []; return { data: rows.slice(from, to + 1), count: rows.length, error: null }; } };
    return q;
  } };
  const source = harness({ [resolve("src/features/pluggy/config.ts")]: { pluggyConfig: () => ({ ownerId: "another" }) } })("src/features/reports/source.ts");
  const data = await source.loadReportData(client, "owner");
  const purchase = data.rows.find(row => row.id === "purchase");
  assert.equal(purchase.person, "Gustavo"); assert.equal(purchase.ownership, "personal");
  assert.equal(purchase.suggestedPerson, "Jackeline");
  const report = buildReport(data, {});
  assert.equal(report.metrics.realIncome, 0);
  assert.equal(report.metrics.purchases, 1);
  assert.equal(report.metrics.cashOut, 5000);
  assert.equal(new Set(calls).size, 13);
});
test("isolated known purchases do not become general rules and PPRO remains available for review", () => {
  const { classificationAdvice, potentialReportDuplicates } = load("src/features/reports/classification.ts");
  const a = fixture("a", { description: "PPRO", merchant: "", amountCents: 44990 });
  const b = fixture("b", { description: "PPRO *MICROSOFT", merchant: "", amountCents: 44990 });
  assert.equal(potentialReportDuplicates([a, b]).length, 1);
  const one = fixture("one", { description: "Marcos Antonio de Paula", merchant: "", amountCents: 1200, dates: { purchase: "2026-09-28" } });
  assert.match(classificationAdvice(one).name, /Picolés/);
  assert.equal(classificationAdvice({ ...one, amountCents: 1300 }), null);
});

test("MCP analytical aggregates and exported detail use exactly the interface engine and validate before access", async () => {
  const data = { rows: [fixture("a"), fixture("b", { ownership: "family" })], identities: [], fetchedAt: "fixture", warnings: [] };
  let calls = 0;
  const tools = harness({ [resolve("src/features/reports/source.ts")]: {
    loadReportData: async (_client, owner) => { assert.equal(owner, "owner"); calls++; return data; },
  } })("src/features/mcp/report-tools.ts");
  const result = await tools.runReportTool("hub_get_financial_report", { limit: 1 }, { client: {}, userId: "owner" });
  const report = buildReport(data, {});
  assert.deepEqual(result.metrics, report.metrics);
  assert.deepEqual(result.groups, report.groups);
  assert.equal(result.count, 2); assert.equal(result.rows.length, 1);
  await assert.rejects(tools.runReportTool("hub_get_financial_report", { start: "2026-11-19", end: "2026-10-19" }, { client: {}, userId: "owner" }));
  assert.equal(calls, 1);
  assert.throws(() => tools.validateReportTool("hub_save_report_setting", { confirm: false, value: {} }));
});
