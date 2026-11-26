import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { getAmountRange, matchesAmount, parseBrlAmount } from "../src/features/shared/amount-filter.ts";
import { createHarness, SIMULATED_TOKENS } from "./mcp-auth-route.test.mjs";

test("amount bounds parse BRL, reject ambiguous fractional cents, and compare signed movements by magnitude", () => {
  assert.equal(parseBrlAmount("R$\u00a01.234,56"), 123456);
  assert.equal(parseBrlAmount("1.725"), 172500);
  assert.equal(parseBrlAmount("10.78"), 1078);
  assert.equal(parseBrlAmount("0,01"), 1);
  assert.equal(parseBrlAmount(213.55), 21355);
  assert.equal(parseBrlAmount(1.0001), null);
  assert.equal(parseBrlAmount("1,234"), null);
  assert.equal(parseBrlAmount("1e2"), null);
  assert.equal(parseBrlAmount("US$ 1,50"), null);
  assert.ok(getAmountRange({ minAmount: "2,00", maxAmountCents: 199 }).error);
  assert.ok(getAmountRange({ amount: "1,00", amountCents: 100 }).error);
  assert.equal(matchesAmount(-213.55, getAmountRange({ amountCents: 21355 })), true);
  assert.equal(matchesAmount(213.54, getAmountRange({ amount: "213,55" })), false);
  assert.equal(matchesAmount(1, getAmountRange({ minAmountCents: 100, maxAmount: "1,00" })), true);
  assert.equal(matchesAmount(0, getAmountRange({ amount: "0,00" })), true);
  assert.equal(matchesAmount(null, getAmountRange({ amount: "0,00" })), false);
});

const person = "e0d6b4f5-eb0d-4a7f-ab3e-b1f854a3a6d2";
const call = async (harness, name, args) => (await harness.request("tools/call", { name, arguments: args }, { token: SIMULATED_TOKENS.read })).body.result;

test("inbox paginates matches after combining amount, status, institution, person and period", async () => {
  let ownerId;
  const row = (sourceKey, overrides = {}) => ({
    sourceKey, origin: "pluggy", institutionId: "xp", personId: person, amount: -213.55, currency: "BRL", date: "2026-11-09",
    description: "Fixture", category: "", candidates: [], review: { state: "reconciled", reviewed: true }, classification: {}, ...overrides,
  });
  const moves = [row("a", { institutionId: "nubank" }), row("b", { personId: null }), row("c", { currency: "USD" }),
    row("d", { amount: 213.54 }), row("e", { date: "2026-10-09" }), row("f"), row("g")];
  const harness = createHarness({ realHandlers: true, modules: {
    [fileURLToPath(new URL("../src/features/pluggy/config.ts", import.meta.url))]: { pluggyConfig: () => ({ ownerId }) },
    [fileURLToPath(new URL("../src/features/pluggy/service.ts", import.meta.url))]: { pluggyDashboard: async () => ({ movements: moves }) },
  } });
  ownerId = harness.user.id;
  const result = await call(harness, "hub_list_import_movements", { source: "pluggy", personId: person, institution: "xp", status: "reconciled",
    start: "2026-11-01", end: "2026-11-30", amount: "R$ 213,55", limit: 1, offset: 1 });
  assert.equal(result.structuredContent.total, 2);
  assert.equal(result.structuredContent.items[0].sourceKey, "g");
});

test("canonical amount and date filters reach the owner-scoped query before pagination", async () => {
  const calls = [];
  const query = {
    select: (...args) => { calls.push(["select", ...args]); return query; },
    eq: (...args) => { calls.push(["eq", ...args]); return query; },
    is: (...args) => { calls.push(["is", ...args]); return query; },
    filter: (...args) => { calls.push(["filter", ...args]); return query; },
    gte: (...args) => { calls.push(["gte", ...args]); return query; },
    lte: (...args) => { calls.push(["lte", ...args]); return query; },
    or: (...args) => { calls.push(["or", ...args]); return query; },
    order: (...args) => { calls.push(["order", ...args]); return query; },
    range: async (...args) => { calls.push(["range", ...args]); return { data: [{ id: "filtered-record" }] }; },
  };
  const harness = createHarness({ realHandlers: true, client: { from: table => { calls.push(["from", table]); return query; } } });
  const result = await call(harness, "hub_list_income", { personId: person, status: "received", start: "2026-11-01", end: "2026-11-30",
    minAmountCents: 55554, maxAmount: "R$ 566,32", limit: 5, offset: 10 });
  assert.equal(result.structuredContent.items[0].id, "filtered-record");
  assert.ok(calls.some(row => row[0] === "eq" && row[1] === "user_id" && row[2] === harness.user.id));
  assert.ok(calls.some(row => row[0] === "filter" && row[1] === "person_id" && row[3] === person));
  assert.ok(calls.some(row => row[0] === "or" && row[1].includes("received_date.gte.2026-11-01")));
  assert.ok(calls.some(row => row[0] === "gte" && row[1] === "amount" && row[2] === 555.54));
  assert.ok(calls.some(row => row[0] === "lte" && row[1] === "amount" && row[2] === 566.32));
  assert.deepEqual(calls.slice(-2), [["order", "id"], ["range", 10, 14]]);
});

test("reimbursement balance filters scan later ranges and account for compensation before slicing", async () => {
  const targets = Array.from({ length: 500 }, (_, index) => ({ id: `filler-${index}`, expected_amount: 250, received_amount: 0, status: "expected" }));
  targets.push({ id: "selected-one", expected_amount: 250, received_amount: 25, compensated_amount: 11.45, status: "partial" });
  targets.push({ id: "selected-two", expected_amount: 213.55, received_amount: 0, status: "expected" });
  const ranges = [];
  const query = {
    select: (_fields, options) => { assert.equal(options.count, "exact"); return query; },
    eq: () => query, is: () => query, in: () => query, order: () => query,
    range: async (first, last) => { ranges.push([first, last]); return { data: targets.slice(first, last + 1), count: targets.length }; },
  };
  const harness = createHarness({ realHandlers: true, client: { from: () => query } });
  const result = await call(harness, "hub_list_pending_charges", { amountCents: 21355, offset: 1, limit: 1 });
  assert.equal(result.structuredContent.items[0].id, "selected-two");
  assert.deepEqual(ranges, [[0, 499], [500, 999]]);
});
