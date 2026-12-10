import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const fixtureOrigin = "https://mcp-route-fixture.invalid";

// These are simulated credentials, never OAuth tokens or database sessions.
export const SIMULATED_TOKENS = Object.freeze({
  full: "fixture-mcp-full-scopes",
  read: "fixture-mcp-read-scope",
  withoutRead: "fixture-mcp-without-read-scope",
  invalid: "fixture-mcp-invalid-token",
  revoked: "fixture-mcp-revoked-token",
});

// Load the actual route, catalogue, argument validators and auth challenge
// helpers. Replace only identity resolution, data execution and admin access.
// The isolated environment contains no credentials and network calls fail.
export function createHarness(options = {}) {
  const calls = { auth: [], read: [], write: [], admin: [] };
  const env = {
    MCP_ENABLED: options.enabled === false ? "false" : "true",
    MCP_OAUTH_READY: options.oauthReady === false ? "false" : "true",
    MCP_ENABLE_WRITES: options.writesEnabled === false ? "false" : "true",
    MCP_DIRECT_WRITES_READY: options.directWritesReady === false ? "false" : "true",
    MCP_PUBLIC_URL: `${fixtureOrigin}/api/mcp`,
    NEXT_PUBLIC_SITE_URL: fixtureOrigin,
    ...options.env,
  };
  const client = options.client ?? Object.freeze({ fixtureOnly: true });
  const user = Object.freeze({ id: "fixture-user-simulated" });
  const modules = new Map();
  const sandbox = vm.createContext({
    console,
    process: { env, cwd: () => projectRoot },
    URL,
    URLSearchParams,
    Request,
    Response,
    Headers,
    AbortSignal,
    Buffer,
    fetch: async () => {
      throw new Error("Network access is forbidden in the simulated route harness.");
    },
  });
  const admin = new Proxy(options.admin ?? {}, {
    get: (target, name) => target[name] ?? (async (...args) => {
      calls.admin.push({ name, args });
      throw new Error("Database/admin access is forbidden in the simulated route harness.");
    }),
  });

  function sourcePath(specifier, importer) {
    const candidate = specifier.startsWith("@/")
      ? resolve(projectRoot, "src", specifier.slice(2))
      : resolve(dirname(importer), specifier);
    return candidate.endsWith(".ts") ? candidate : `${candidate}.ts`;
  }

  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    assert.ok(existsSync(filename), `Missing source dependency: ${filename}`);
    const loadedModule = { exports: {} };
    modules.set(filename, loadedModule);
    const compiled = ts.transpileModule(readFileSync(filename, "utf8"), {
      fileName: filename,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    }).outputText;
    const localRequire = (specifier) => {
      if (specifier === "server-only") return {};
      if (specifier === "@/features/mcp/admin" || specifier === "./admin") return admin;
      if (specifier.startsWith("@/") || specifier.startsWith(".")) {
        const target = sourcePath(specifier, filename);
        return options.modules?.[target] ?? load(target);
      }
      return require(specifier);
    };
    const execute = new vm.Script(
      `(function (exports, require, module, __filename, __dirname) {\n${compiled}\n})`,
      { filename },
    ).runInContext(sandbox);
    execute(loadedModule.exports, localRequire, loadedModule, filename, dirname(filename));

    if (filename === resolve(projectRoot, "src/features/mcp/auth.ts")) {
      loadedModule.exports.getMcpAuthContext = async (request) => {
        calls.auth.push({ authorizationPresent: request.headers.has("authorization") });
        if (options.authFailureStatus) {
          return { error: "Simulated authentication service unavailable.", status: options.authFailureStatus };
        }
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        const scopes = token === SIMULATED_TOKENS.full ? ["mcp:read", "mcp:write"]
          : token === SIMULATED_TOKENS.read ? ["mcp:read"]
            : token === SIMULATED_TOKENS.withoutRead ? ["mcp:write"] : null;
        return scopes
          ? { user, client, scopes }
          : { error: "Simulated missing, invalid or revoked OAuth token.", status: 401 };
      };
    }
    if (!options.realHandlers && filename === resolve(projectRoot, "src/features/mcp/tools.ts")) {
      loadedModule.exports.runReadTool = async (name, args, context) => {
        calls.read.push({ name, args, context });
        return { fixtureOnly: true, people: [{ id: "fixture-person", name: "Simulated person" }] };
      };
      loadedModule.exports.runWriteTool = async (name, args, context) => {
        calls.write.push({ name, args, context });
        return { fixtureOnly: true, id: "fixture-write-result" };
      };
    }
    return loadedModule.exports;
  }

  const route = load(resolve(projectRoot, "src/app/api/mcp/route.ts"));
  const auth = load(resolve(projectRoot, "src/features/mcp/auth.ts"));
  const tools = load(resolve(projectRoot, "src/features/mcp/tools.ts"));

  async function request(method, params = {}, requestOptions = {}) {
    const token = requestOptions.token === undefined ? SIMULATED_TOKENS.full : requestOptions.token;
    const headers = new Headers({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      ...requestOptions.headers,
    });
    if (token !== null) headers.set("authorization", `Bearer ${token}`);
    const response = await route.POST(new Request(`${fixtureOrigin}/api/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: "fixture-request", method, params }),
    }));
    const text = await response.text();
    return { response, body: text ? JSON.parse(text) : null };
  }

  return { route, request, calls, env, client, user, tools: tools.hubTools, auth };
}

function assertNoExecution(harness) {
  assert.equal(harness.calls.read.length, 0, "A private read handler ran without authorization.");
  assert.equal(harness.calls.write.length, 0, "A write handler ran without authorization.");
  assert.equal(harness.calls.admin.length, 0, "The route reached an admin/database operation.");
}

function assertChallenge(body, error, requiredScopes) {
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.id, "fixture-request");
  assert.equal(body.result?.isError, true);
  assert.ok(body.result.content.some((item) => item.type === "text" && item.text.length > 0));
  const challenges = body.result._meta?.["mcp/www_authenticate"];
  assert.ok(Array.isArray(challenges) && challenges.length > 0, "Missing tool-level OAuth challenge.");
  assert.ok(challenges.every((challenge) => typeof challenge === "string"));
  assert.match(challenges[0], /^Bearer\s/);
  assert.ok(challenges[0].includes(`resource_metadata="${fixtureOrigin}/.well-known/oauth-protected-resource/api/mcp"`));
  assert.ok(challenges[0].includes(`error="${error}"`));
  assert.match(challenges[0], /error_description="[^"]+"/);
  if (requiredScopes) {
    const scope = /scope="([^"]*)"/.exec(challenges[0])?.[1]?.split(/\s+/).filter(Boolean);
    assert.deepEqual(scope?.sort(), [...requiredScopes].sort());
  }
}

function registerTests() {
  test("MCP import validates owner, write scope, selected keys and the signed approval", async () => {
    const fixtureId = "a08b786b-894c-4e06-a657-203a9cbba401";
    const sourceKey = `pluggy:${fixtureId}:${fixtureId}:${fixtureId}`;
    const version = "2026-11-21T12:00:00Z";
    const review = { state: "pending", categoryId: null, ownership: "personal", updatedAt: version, reviewed: false };
    const movements = [{ sourceKey, date: "2026-11-21", amount: -12, description: "Débito sintético", direction: "DEBIT", operationType: "PIX", kind: "expense", origin: "pluggy", bank: "Nubank", institutionId: "nubank", accountType: "BANK", bankStatus: "PENDING", currency: "BRL", review, classification: { categoryId: null }, candidates: [] }];
    const lookup = new Map();
    let reads = 0;
    let writes = 0;
    let replay = null;
    let ownerId = "not-owner";
    const harness = createHarness({
      realHandlers: true,
      env: { MCP_CONFIRMATION_SECRET: "fixture-only-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
      modules: {
        [resolve(projectRoot, "src/features/pluggy/config.ts")]: { pluggyConfig: () => ({ ownerId }) },
        [resolve(projectRoot, "src/features/pluggy/service.ts")]: { pluggyDashboard: async () => { reads++; return { movements, categories: [], ready: true, stagingPending: false }; } },
      },
      admin: {
        createMcpActionRequest: async proposal => lookup.set(proposal.id, JSON.parse(JSON.stringify({ ...proposal, status: "pending" }))),
        getMcpActionRequest: async (owner, id) => ({ data: lookup.get(id)?.user_id === owner ? lookup.get(id) : null }),
        confirmMcpImportReview: async (_owner, id) => {
          if (replay) return { data: replay };
          writes++;
          lookup.get(id).status = "completed";
          replay = { items: [{ sourceKey, ok: true }] };
          return { data: replay };
        },
      },
    });
    const call = async (name, args, token = SIMULATED_TOKENS.full) => (await harness.request("tools/call", { name, arguments: args }, { token })).body;
    const readable = "hub_list_import_movements";
    const prepare = "hub_prepare_import_reviews";
    const confirm = "hub_confirm_import_reviews";
    assert.equal((await call(readable, { source: "pluggy" })).result.isError, true);
    assert.equal(reads, 0);
    ownerId = harness.user.id;
    const status = body => JSON.parse(body.result.content[0].text);
    const selected = { sourceKey, action: "classify", expectedUpdatedAt: version };
    assert.equal(status(await call(readable,{ source: "pluggy", ownership: null })).items[0].ownership, null);
    assert.equal((await call(prepare,{ items: [selected, selected] })).result.isError, true);
    const denied = await call(confirm,{ confirmationId: fixtureId, confirmationText: "CONFIRMO CONCILIAR" },SIMULATED_TOKENS.read);
    assertChallenge(denied,"insufficient_scope",["mcp:read","mcp:write"]);
    const newExpense = { ...selected, action: "create", ownership: "family", confirmOrdinaryMovement: true, target: "accounts_payable" };
    const blocked = status(await call(prepare,{ items: [newExpense] }));
    assert.equal(blocked.confirmationId, null);
    movements[0].bankStatus = "POSTED";
    movements[0].operationType = "OWN_TRANSFER";
    assert.equal(status(await call(prepare, { items: [newExpense] })).confirmationId, null);
    movements[0].operationType = "PIX";
    assert.match(status(await call(prepare, { items: [{ ...newExpense, targetId: fixtureId }] })).items[0].error, /registro indicado/);
    const oldDraft = status(await call(prepare, { items: [newExpense] }));
    assert.ok(oldDraft.confirmationId);
    assert.equal(oldDraft.items[0].create.target, "accounts_payable");
    const debit = { ...movements[0] };
    Object.assign(movements[0], { kind: "income", direction: "CREDIT", amount: 2000, description: "Salário sintético", operationType: "SALARIO" });
    const newSalary = { ...newExpense, ownership: "personal", inflowKind: "real_income", target: "income_sources" };
    const salaryDraft = status(await call(prepare, { items: [newSalary] }));
    assert.ok(salaryDraft.confirmationId);
    assert.equal(salaryDraft.items[0].create.args.sourceType, "real_income");
    assert.equal(salaryDraft.items[0].create.args.receivedDate, "2026-11-21");
    assert.equal(salaryDraft.items[0].classification.target, null);
    assert.match(status(await call(prepare, { items: [{ ...newSalary, target: "accounts_payable" }] })).items[0].error, /destino.*incompatível/);
    Object.assign(movements[0], debit);
    movements[0].kind = "invoice_payment";
    const stale = await call(confirm, { confirmationId: oldDraft.confirmationId, confirmationText: "CONFIRMO CONCILIAR" });
    assert.equal(stale.result.isError, true);
    assert.match(stale.result.content[0].text, /ciclo da fatura mudou/);
    assert.equal(writes, 0);
    assert.equal(status(await call(prepare, { items: [selected] })).confirmationId, null);
    movements[0].kind = "expense";
    const proposed = status(await call(prepare,{ items: [selected] }));
    const approved = { confirmationId: proposed.confirmationId, confirmationText: "CONFIRMO CONCILIAR" };
    assert.equal(lookup.get(proposed.confirmationId).arguments.items[0].classification.ownership, null);
    assert.equal((await call(confirm,{ ...approved, confirmationText: "sim" })).result.isError, true);
    assert.equal((await call(confirm,{ ...approved, items: [] })).result.isError, true);
    assert.equal(writes,0);
    const saved = lookup.get(proposed.confirmationId);
    lookup.set(proposed.confirmationId, { ...saved, arguments: { ...saved.arguments, otherChange: true } });
    assert.equal((await call(confirm,approved)).result.isError, true);
    lookup.set(proposed.confirmationId,saved);
    assert.deepEqual(status(await call(confirm,approved)), { items: [{ sourceKey, ok: true }] });
    assert.deepEqual(status(await call(confirm,approved)), { items: [{ sourceKey, ok: true }] });
    assert.equal(writes, 1);
  });

  test("MCP previews a receipt with a divergent date and requires the signed, unchanged credit", async () => {
    const fixtureId = "a08b786b-894c-4e06-a657-203a9cbba401";
    const sourceKey = `pluggy:${fixtureId}:${fixtureId}:${fixtureId}`;
    const targetId = "3f372b74-3e18-419a-88b2-c12d2a434456";
    const version = "2026-11-21T12:00:00Z";
    const sourceDate = "2026-11-21";
    const recordedDate = "2026-11-01";
    const movement = {
      sourceKey, date: sourceDate, amount: 200, description: "Pix sintético", kind: "income", origin: "pluggy", bank: "Nubank", institutionId: "nubank",
      direction: "CREDIT", accountType: "BANK", bankStatus: "POSTED", currency: "BRL", operationType: "PIX",
      review: { state: "pending", updatedAt: version, reviewed: false }, classification: { categoryId: null }, candidates: [],
    };
    const canonical = { id: targetId, name: "Reembolso sintético", amount: 200, received_date: recordedDate, updated_at: version, inflow_kind: "reimbursement", linked_reimbursement_id: fixtureId };
    const requests = new Map();
    let confirms = 0;
    let ownerId;
    const harness = createHarness({
      realHandlers: true,
      env: { MCP_CONFIRMATION_SECRET: "fixture-only-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
      client: { from(table) {
        assert.equal(table, "income_sources");
        const predicates = [];
        const query = {
          select: () => query,
          eq(column, value) { predicates.push([column, value]); return query; },
          is: (column, value) => { assert.equal(column, "archived_at"); assert.equal(value, null); return query; },
          order: () => query,
          async limit() {
            assert.deepEqual(predicates, [["user_id", ownerId], ["status", "received"], ["amount", 200]]);
            return { data: [canonical] };
          },
          async maybeSingle() {
            assert.deepEqual(predicates, [["user_id", ownerId], ["status", "received"], ["id", targetId]]);
            return { data: canonical };
          },
        };
        return query;
      } },
      modules: {
        [resolve(projectRoot, "src/features/pluggy/config.ts")]: { pluggyConfig: () => ({ ownerId }) },
        [resolve(projectRoot, "src/features/pluggy/service.ts")]: { pluggyDashboard: async () => ({ movements: [movement], categories: [], ready: true, stagingPending: false }) },
      },
      admin: {
        createMcpActionRequest: async (proposal) => requests.set(proposal.id, { ...proposal, status: "pending" }),
        getMcpActionRequest: async (_owner, id) => ({ data: requests.get(id) }),
        confirmMcpImportReview: async (_owner, id, _signature, dedicated) => {
          const request = requests.get(id);
          assert.equal(dedicated, true);
          if (request.status === "completed") return { data: request.result };
          confirms++;
          request.status = "completed";
          request.result = { items: [{ sourceKey, ok: true, result: { financialWrites: 0, reimbursementDeduction: 0 } }] };
          return { data: request.result };
        },
      },
    });
    ownerId = harness.user.id;
    const call = async (name, args, token = SIMULATED_TOKENS.full) => (await harness.request("tools/call", { name, arguments: args }, { token })).body.result;
    const detail = await call("hub_get_import_movement", { sourceKey }, SIMULATED_TOKENS.read);
    assert.equal(detail.structuredContent.receiptDateCandidates[0].recordedDate, recordedDate);
    assert.equal(detail.structuredContent.receiptDateCandidates[0].linkedReimbursement, true);
    const selection = { sourceKey, action: "link_receipt", expectedUpdatedAt: version, targetId };
    const withoutReason = await call("hub_prepare_import_reviews", { items: [selection] });
    assert.equal(withoutReason.structuredContent.confirmationId, null);
    const reason = "Comprovante confirma a diferença entre as duas datas.";
    const draft = (await call("hub_prepare_import_reviews", { items: [{ ...selection, reconciliationReason: reason }] })).structuredContent;
    const confirmationId = draft.confirmationId;
    assert.ok(confirmationId);
    assert.equal(draft.items[0].financialWrites, 0);
    assert.equal(draft.items[0].reimbursementDeduction, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(requests.get(confirmationId).arguments.items[0])), {
      source: "pluggy_receipt", sourceKey, expectedUpdatedAt: version,
      receipt: { id: targetId, version, recordedDate, reason, sourceDate, amountCents: 20000 },
    });
    const approve = { confirmationId, confirmationText: "CONFIRMO CONCILIAR" };
    const noApproval = await call("hub_confirm_import_reviews", { ...approve, confirmationText: "sim" });
    assert.equal(noApproval.isError, true);
    movement.amount = 201;
    const changed = await call("hub_confirm_import_reviews", approve);
    assert.equal(changed.isError, true);
    assert.equal(confirms, 0);
    movement.amount = 200;
    const confirmed = await call("hub_confirm_import_reviews", approve);
    assert.equal(confirmed.structuredContent.items[0].result.reimbursementDeduction, 0);
    assert.deepEqual((await call("hub_confirm_import_reviews", approve)).structuredContent, confirmed.structuredContent);
    assert.equal(confirms, 1);
    assert.equal(canonical.received_date, recordedDate);
    assert.equal(canonical.amount, 200);
  });

  test("MCP prepares a group of settled credits and requires every source version on confirmation", async () => {
    const ids = ["60100000-0000-4000-8000-000000000001", "60100000-0000-4000-8000-000000000002", "60100000-0000-4000-8000-000000000003"];
    const [first, second] = ids.map((id) => `pluggy:${ids[0]}:${ids[1]}:${id}`);
    const version = "2026-11-21T12:00:00Z";
    const rows = [first, second].map((sourceKey, index) => ({
      sourceKey, date: `2026-11-2${index}`, amount: index ? 225 : 1500,
      kind: "income", direction: "CREDIT", accountType: "BANK", bankStatus: "POSTED", currency: "BRL", operationType: "PIX",
      review: { state: "pending", updatedAt: version },
    }));
    const receipt = { id: ids[2], name: "Parcela já recebida", amount: 1725, received_date: "2026-11-22", updated_at: version };
    const proposals = new Map();
    let owner;
    let confirms = 0;
    const harness = createHarness({
      realHandlers: true,
      env: { MCP_CONFIRMATION_SECRET: "fixture-only-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
      client: { from() {
        const query = { select: () => query, eq: () => query, is: () => query, in: async () => ({ data: [receipt] }) };
        return query;
      } },
      modules: {
        [resolve(projectRoot, "src/features/pluggy/config.ts")]: { pluggyConfig: () => ({ ownerId: owner }) },
        [resolve(projectRoot, "src/features/pluggy/service.ts")]: { pluggyDashboard: async () => ({ movements: rows, ready: true, stagingPending: false }) },
      },
      admin: {
        createMcpActionRequest: async (proposal) => proposals.set(proposal.id, { ...proposal, status: "pending" }),
        getMcpActionRequest: async (_owner, id) => ({ data: proposals.get(id) }),
        confirmMcpImportReview: async (_owner, id, _signature, dedicated) => {
          assert.equal(dedicated, true);
          confirms++;
          return { data: { confirmationId: id } };
        },
      },
    });
    owner = harness.user.id;
    const call = async (name, args) => (await harness.request("tools/call", { name, arguments: args })).body.result;
    const selection = { sourceKey: first, expectedUpdatedAt: version, action: "link_receipts_group",
      additionalSources: [{ sourceKey: second, expectedUpdatedAt: version }], receiptIds: [receipt.id], reconciliationReason: "Créditos conferidos no extrato" };
    const draft = (await call("hub_prepare_import_reviews", { items: [selection] })).structuredContent;
    assert.ok(draft.confirmationId);
    assert.equal(draft.items[0].totalCents, 172500);
    assert.equal(draft.items[0].reimbursementDeduction, 0);
    assert.equal(proposals.get(draft.confirmationId).arguments.items[0].source, "pluggy_receipt_group");
    const approve = { confirmationId: draft.confirmationId, confirmationText: "CONFIRMO CONCILIAR" };
    assert.equal((await call("hub_confirm_import_reviews", { ...approve, confirmationText: "ok" })).isError, true);
    rows[1].review.updatedAt = "2026-11-22T12:00:00Z";
    assert.match((await call("hub_confirm_import_reviews", approve)).content[0].text, /créditos do grupo mudaram/);
    assert.equal(confirms, 0);
    rows[1].review.updatedAt = version;
    assert.equal((await call("hub_confirm_import_reviews", approve)).structuredContent.confirmationId, draft.confirmationId);
    assert.equal(confirms, 1);
  });

  test("MCP prepares a validated bank invoice and rejects approval after the statement changes", async () => {
    const cardId = "13da59df-229d-4cb4-94c2-a0aa63c401ef";
    const sourceKey = `pluggy:${cardId}:${cardId}:bill:${cardId}`;
    const cycle = {
      sourceKey, institutionId: "xp", sourceStatus: "reported", matchedCardId: cardId,
      sourceConflict: false, totalCents: 35000, paidCents: 12000, outstandingCents: 23000,
      dueDate: "2026-11-10", closingDate: "2026-10-28", capturedAt: "2026-11-21T12:00:00Z",
      previousBalanceCents: 5000, interestCents: 300, iofCents: 100, feeCents: 200,
      payments: [{ id: "fixture-payment", date: "2026-11-10", amountCents: 12000 }], unassignedPayments: [],
    };
    const requests = new Map();
    let calls = 0;
    let ownerId;
    const harness = createHarness({
      realHandlers: true,
      env: { MCP_CONFIRMATION_SECRET: "fixture-only-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
      modules: {
        [resolve(projectRoot, "src/features/pluggy/config.ts")]: { pluggyConfig: () => ({ ownerId }) },
        [resolve(projectRoot, "src/features/pluggy/invoice-source.ts")]: { loadPluggyInvoiceSource: async () => ({
          invoices: [cycle], official: [], cards: [{ id: cardId, name: "XP sintético", closing_day: 28, due_day: 10, updated_at: "2026-11-21T12:00:00Z" }],
        }) },
      },
      admin: {
        createMcpActionRequest: async (proposal) => requests.set(proposal.id, { ...proposal, status: "pending" }),
        getMcpActionRequest: async (_owner, id) => ({ data: requests.get(id) }),
        confirmMcpImportReview: async (_owner, id, _signature, dedicated) => {
          assert.equal(dedicated, true);
          calls++;
          return { data: { confirmationId: id } };
        },
      },
    });
    ownerId = harness.user.id;
    const call = async (name, args) => (await harness.request("tools/call", { name, arguments: args })).body.result;
    const read = (await call("hub_list_pluggy_invoices", { institution: "xp", start: "2026-11-01" })).structuredContent;
    const { expectedUpdatedAt } = read.items[0];
    const selection = { sourceKey, action: "apply_pluggy_invoice", expectedUpdatedAt, creditCardId: cardId };
    const draft = (await call("hub_prepare_import_reviews", { items: [selection] })).structuredContent;
    assert.ok(draft.confirmationId);
    assert.equal(draft.items[0].after.referenceMonth, "2026-10-01");
    assert.equal(draft.items[0].after.previousBalanceCents, 5000);
    assert.equal(draft.items[0].after.paidCents, 12000);
    assert.equal(calls, 0);
    const confirmation = { confirmationId: draft.confirmationId, confirmationText: "CONFIRMO CONCILIAR" };
    cycle.totalCents = 35500;
    assert.match((await call("hub_confirm_import_reviews", confirmation)).content[0].text, /dados da fatura mudaram/);
    assert.equal(calls, 0);
    cycle.totalCents = 35000;
    cycle.capturedAt = "2026-11-22T12:00:00Z";
    assert.equal((await call("hub_confirm_import_reviews", confirmation)).structuredContent.confirmationId, draft.confirmationId);
    assert.equal(calls, 1);
  });

  for (const method of ["initialize", "tools/list"]) {
    for (const [label, token] of [["missing", null], ["invalid", SIMULATED_TOKENS.invalid]]) {
      test(`${method} keeps HTTP 401 discovery protected with a ${label} simulated token`, async () => {
        const harness = createHarness();
        const { response } = await harness.request(method, {}, { token });
        assert.equal(response.status, 401);
        const challenge = response.headers.get("WWW-Authenticate");
        assert.match(challenge, /^Bearer\s/);
        assert.ok(challenge.includes(`resource_metadata="${fixtureOrigin}/.well-known/oauth-protected-resource/api/mcp"`));
        assert.ok(challenge.includes('error="invalid_token"'));
        assertNoExecution(harness);
      });
    }
  }

  for (const [label, token] of [
    ["missing", null],
    ["invalid", SIMULATED_TOKENS.invalid],
    ["revoked", SIMULATED_TOKENS.revoked],
  ]) {
    test(`tools/call with a ${label} simulated token carries the OAuth linking challenge`, async () => {
      const harness = createHarness();
      const { response, body } = await harness.request("tools/call", {
        name: "hub_list_people", arguments: {},
      }, { token });
      assert.equal(response.status, 200, "Tool auth failure must reach the host as an MCP tool result.");
      assertChallenge(body, "invalid_token");
      assertNoExecution(harness);
    });
  }

  for (const [label, args] of [
    ["valid arguments", { idempotencyKey: "fixture-person-01", name: "Simulated person" }],
    ["empty arguments", {}],
  ]) {
    test(`a read-only simulated grant cannot write with ${label} and requests both scopes`, async () => {
      const harness = createHarness();
      const { response, body } = await harness.request("tools/call", {
        name: "hub_create_person", arguments: args,
      }, { token: SIMULATED_TOKENS.read });
      assert.equal(response.status, 200);
      assertChallenge(body, "insufficient_scope", ["mcp:read", "mcp:write"]);
      assertNoExecution(harness);
    });
  }

  test("a simulated grant without mcp:read cannot read and requests its missing scope", async () => {
    const harness = createHarness();
    const { response, body } = await harness.request("tools/call", {
      name: "hub_list_people", arguments: {},
    }, { token: SIMULATED_TOKENS.withoutRead });
    assert.equal(response.status, 200);
    assertChallenge(body, "insufficient_scope", ["mcp:read"]);
    assertNoExecution(harness);
  });

  test("automatic reimbursement settlement signs the oldest-first allocation and requires explicit approval", async () => {
    const personId = "a08b786b-894c-4e06-a657-203a9cbba401";
    const older = "a08b786b-894c-4e06-a657-203a9cbba402";
    const newer = "a08b786b-894c-4e06-a657-203a9cbba403";
    const expectedUpdatedAt = "2026-11-21T12:00:00Z";
    const titles = [
      { id: older, expected_date: "2026-11-01", expected_amount: 120, received_amount: 20, status: "partial", updated_at: expectedUpdatedAt },
      { id: newer, expected_date: "2026-11-02", expected_amount: 150, received_amount: 0, status: "expected", updated_at: expectedUpdatedAt },
    ];
    const requests = new Map();
    let confirms = 0;
    const harness = createHarness({
      realHandlers: true,
      env: { MCP_CONFIRMATION_SECRET: "fixture-only-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
      client: { from(table) {
        assert.ok(["people", "reimbursements"].includes(table));
        const ordering = [];
        const query = {
          select: () => query, eq: () => query, is: () => query, in: () => query,
          order: (field) => { ordering.push(field); return query; },
          async maybeSingle() { return { data: { id: personId, name: "Pessoa sintética" } }; },
          then(resolve) { assert.deepEqual(ordering, ["expected_date", "created_at", "id"]); resolve({ data: titles }); },
        };
        return query;
      } },
      admin: {
        createMcpActionRequest: async (proposal) => requests.set(proposal.id, { ...proposal, status: "pending" }),
        getMcpActionRequest: async (_owner, id) => ({ data: requests.get(id) }),
        confirmReimbursementSettlement: async (_owner, id) => {
          confirms++;
          return { data: { confirmationId: id, incomeSourceId: "synthetic", newReimbursements: 0 } };
        },
      },
    });
    const call = async (name, args) => (await harness.request("tools/call", { name, arguments: args })).body.result;
    const selection = { personId, kind: "payment", effectiveDate: "2026-11-12", amountCents: 21355,
      idempotencyKey: "fixture-reimbursement-release", allocation: "automatic",
      titles: [{ id: newer, expectedUpdatedAt }, { id: older, expectedUpdatedAt }] };
    const proposal = (await call("hub_prepare_reimbursement_settlement", selection)).structuredContent;
    assert.ok(proposal.confirmationId);
    assert.deepEqual(proposal.titles.map((row) => row.amountCents), [10000, 11355]);
    assert.deepEqual(proposal.titles.map((row) => row.openAfterCents), [0, 3645]);
    assert.equal(proposal.incomeEntries, 1);
    assert.equal(proposal.newReimbursements, 0);
    assert.equal(confirms, 0);
    const denied = await call("hub_confirm_reimbursement_settlement", { confirmationId: proposal.confirmationId, confirmationText: "sim" });
    assert.equal(denied.isError, true);
    assert.equal(confirms, 0);
    const saved = await call("hub_confirm_reimbursement_settlement", { confirmationId: proposal.confirmationId, confirmationText: "CONFIRMO A BAIXA" });
    assert.equal(saved.structuredContent.incomeSourceId, "synthetic");
    assert.equal(confirms, 1);
  });

  test("the authenticated real catalogue contains 88 tools and OAuth security schemes", async () => {
    const harness = createHarness();
    const { response, body } = await harness.request("tools/list");
    assert.equal(response.status, 200);
    const listed = body.result.tools;
    assert.equal(listed.length, 88);
    assert.equal(new Set(listed.map((tool) => tool.name)).size, 88);
    for (const name of ["hub_list_people", "hub_list_categories", "hub_archive_record", "hub_import_subscriptions", "hub_list_pluggy_invoices"]) {
      assert.ok(listed.some((tool) => tool.name === name), `Missing requested tool: ${name}`);
    }
    for (const tool of listed) {
      assert.deepEqual(tool.securitySchemes, [{
        type: "oauth2", scopes: tool.annotations.readOnlyHint ? ["mcp:read"] : ["mcp:read", "mcp:write"],
      }]);
      assert.notEqual(tool._meta?.["openai/visibility"], "private");
      if (tool._meta?.ui?.visibility) assert.ok(tool._meta.ui.visibility.includes("model"));
      if (tool._meta?.securitySchemes) assert.deepEqual(tool._meta.securitySchemes, tool.securitySchemes);
    }
    assertNoExecution(harness);
  });

  test("disabling writes preserves the 32 real read tools", async () => {
    const harness = createHarness({ writesEnabled: false });
    const { response, body } = await harness.request("tools/list");
    assert.equal(response.status, 200);
    assert.equal(body.result.tools.length, 32);
    assert.ok(body.result.tools.every((tool) => tool.annotations.readOnlyHint));
    assertNoExecution(harness);
  });

  test("a simulated valid read uses only the resolved user context", async () => {
    const harness = createHarness();
    const { response, body } = await harness.request("tools/call", {
      name: "hub_list_people", arguments: { limit: 1 },
    }, { token: SIMULATED_TOKENS.read });
    assert.equal(response.status, 200);
    assert.notEqual(body.result.isError, true);
    assert.equal(body.result.structuredContent.fixtureOnly, true);
    assert.equal(harness.calls.read.length, 1);
    assert.equal(harness.calls.read[0].context.client, harness.client);
    assert.equal(harness.calls.read[0].context.userId, harness.user.id);
    assert.equal(harness.calls.write.length, 0);
    assert.equal(harness.calls.admin.length, 0);
  });

  test("a full-scope simulated grant reaches only the simulated writer", async () => {
    const harness = createHarness();
    const { response, body } = await harness.request("tools/call", {
      name: "hub_create_person", arguments: { idempotencyKey: "fixture-person-01", name: "Simulated person" },
    });
    assert.equal(response.status, 200);
    assert.notEqual(body.result.isError, true);
    assert.equal(body.result.structuredContent.fixtureOnly, true);
    assert.equal(harness.calls.write.length, 1);
    assert.equal(harness.calls.write[0].context.client, harness.client);
    assert.equal(harness.calls.write[0].context.userId, harness.user.id);
    assert.equal(harness.calls.read.length, 0);
    assert.equal(harness.calls.admin.length, 0);
  });

  test("an invalid real argument schema never reaches even the simulated writer", async () => {
    const harness = createHarness();
    const { body } = await harness.request("tools/call", {
      name: "hub_create_person", arguments: { idempotencyKey: "short", name: "Simulated person" },
    });
    assert.equal(body.result.isError, true);
    assertNoExecution(harness);
  });

  test("the write gate still blocks a valid full-scope simulated call", async () => {
    const harness = createHarness({ writesEnabled: false });
    const { body } = await harness.request("tools/call", {
      name: "hub_create_person", arguments: { idempotencyKey: "fixture-person-01", name: "Simulated person" },
    });
    assert.equal(body.result.isError, true);
    assertNoExecution(harness);
  });

  test("unsupported subsequent MCP protocol versions remain HTTP 400", async () => {
    const harness = createHarness();
    const { response } = await harness.request("tools/list", {}, {
      headers: { "MCP-Protocol-Version": "2099-01-01" },
    });
    assert.equal(response.status, 400);
    assertNoExecution(harness);
  });

  test("an untrusted browser origin remains HTTP 403 before identity resolution", async () => {
    const harness = createHarness();
    const { response } = await harness.request("tools/list", {}, {
      headers: { origin: "https://untrusted-fixture.invalid" },
    });
    assert.equal(response.status, 403);
    assert.equal(harness.calls.auth.length, 0);
    assertNoExecution(harness);
  });

  test("an authentication service failure remains HTTP 500 without an OAuth challenge", async () => {
    const harness = createHarness({ authFailureStatus: 500 });
    const { response, body } = await harness.request("tools/call", {
      name: "hub_list_people", arguments: {},
    });
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("WWW-Authenticate"), null);
    assert.equal(body.result?._meta?.["mcp/www_authenticate"], undefined);
    assertNoExecution(harness);
  });

  for (const [label, options] of [["MCP disabled", { enabled: false }], ["OAuth unready", { oauthReady: false }]]) {
    test(`${label} remains HTTP 503 before identity resolution`, async () => {
      const harness = createHarness(options);
      const { response } = await harness.request("tools/list");
      assert.equal(response.status, 503);
      assert.equal(harness.calls.auth.length, 0);
      assertNoExecution(harness);
    });
  }
}

// Importing createHarness for Inspector fixtures does not run the test suite.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) registerTests();
