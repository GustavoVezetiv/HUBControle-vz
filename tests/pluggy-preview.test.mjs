import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";
const require = createRequire(import.meta.url);
const ts = require("typescript");
const root = fileURLToPath(new URL("../", import.meta.url));
function harness(overrides = {}, env = {}, globals = {}) {
  const cache = new Map();
  function load(path) {
    if (cache.has(path)) return cache.get(path);
    const mod = { exports: {} };
    cache.set(path, mod.exports);
    const code = ts.transpileModule(readFileSync(path, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const scoped = (name) =>
      name in overrides
        ? overrides[name]
        : name === "server-only"
          ? {}
          : name.startsWith("node:")
            ? require(name)
            : load(
                resolve(
                  name.startsWith("@/") ? resolve(root, "src") : dirname(path),
                  `${name.startsWith("@/") ? name.slice(2) : name}.ts`,
                ),
              );
    vm.runInNewContext(`(function(require,module,exports){${code}\n})`, {
      URL,
      URLSearchParams,
      Response,
      Request,
      Headers,
      ReadableStream,
      TextEncoder,
      TextDecoder,
      AbortSignal,
      Buffer,
      structuredClone,
      process: { env, cwd: () => root },
      fetch: async () => {
        throw new Error("Unexpected network in test.");
      },
      ...globals,
    })(scoped, mod, mod.exports);
    return mod.exports;
  }
  return (path) => load(resolve(root, path));
}
const load = harness();
const { createPluggyReader } = load("src/features/pluggy/client.ts");
const { buildPluggyPreview } = load("src/features/pluggy/preview.ts");
const { bankEvidence, bankSearchText, recoverBankEvidence, suggestBankTransfers } = load("src/features/pluggy/bank-metadata.ts");
const { buildPluggyInvoicePreview } = load("src/features/pluggy/invoice-reconciliation.ts");
const { indexMerchantHistory, merchantEvidence, merchantMetadata, normalizeMerchant, recognizeMerchant, validCnpj } =
  load("src/features/pluggy/merchants.ts");

test("bank metadata uses documented payer and receiver fields without serializing full identifiers", () => {
  const reference = "E1823612020261103EXEMPLO";
  const raw = {
    descriptionRaw: "PIX com CPF 123.456.789-00",
    operationType: "PIX", operationTypeAdditionalInfo: "Pix recebido", providerCode: "cod-001", providerId: "provider-42",
    balance: 0, amountInAccountCurrency: 0, order: 0,
    paymentData: {
      paymentMethod: "PIX", referenceNumber: reference, receiverReferenceId: "pedido-42",
      payer: { name: "João Exemplo", documentNumber: { type: "CPF", value: "123.456.789-00" }, accountNumber: "770001-2", branchNumber: "0415", routingNumber: "260" },
      receiver: { name: "Maria Exemplo", documentNumber: { type: "CNPJ", value: "22.222.222/0001-22" }, routingNumberISPB: "00360305" },
      boletoMetadata: { baseAmount: 100, discountAmount: 0, interestAmount: 1, digitableLine: "123456789123456789123456789123456789123456789" },
    },
    creditCardMetadata: { cardNumber: "4321", paymentType: "A_PRAZO", billPostDate: "2026-11-04" },
  };
  const { metadata, transfer } = bankEvidence(raw);
  assert.equal(transfer, true);
  assert.equal(metadata.paymentCoverage, "both_parties");
  assert.equal(metadata.payer.institution, "Nubank");
  assert.equal(metadata.receiver.institution, "Caixa");
  assert.equal(metadata.payer.documentMasked, "••••00");
  assert.equal(metadata.receiver.documentMasked, "••••22");
  assert.equal(metadata.payer.accountMasked, "••••0012");
  assert.equal(metadata.payer.branchMasked, "••••15");
  assert.equal(metadata.referenceNumber, reference);
  assert.equal(metadata.amountInAccountCurrency, 0);
  assert.equal(metadata.boleto.discountAmount, 0);
  assert.equal(metadata.card.numberMasked, "••••4321");
  assert.match(bankSearchText(metadata), /João Exemplo.*Maria Exemplo/);
  assert.doesNotMatch(JSON.stringify(metadata), /123\.456\.789|22\.222\.222|770001|0415|123456789123456789/);
});

test("absence, empty container, method only and the Nubank receiver-document-only shape are distinct", () => {
  assert.equal(bankEvidence({}).metadata.paymentCoverage, "absent");
  assert.equal(bankEvidence({ paymentData: { paymentMethod: null, payer: {} } }).metadata.paymentCoverage, "empty");
  assert.equal(bankEvidence({ paymentData: { paymentMethod: "PIX" } }).metadata.paymentCoverage, "payment_only");
  const partial = bankEvidence({ operationType: "OUTROS", paymentData: {
    paymentMethod: "OTHER", receiver: { documentNumber: { type: "CPF", value: "***.321.***-**" } },
  } });
  assert.equal(partial.transfer, false);
  assert.equal(partial.metadata.paymentCoverage, "one_party");
  assert.equal(partial.metadata.payer, null);
  assert.equal(partial.metadata.receiver.name, null);
  assert.equal(partial.metadata.receiver.documentType, "CPF");
});

test("recovery fills gaps for the exact source and preserves original staged fields and contradictory parties", () => {
  const current = { id: "id", accountId: "acct", amount: 102, date: "2026-11-03",
    paymentData: { paymentMethod: "PIX", receiver: { name: "Novo Nome" } }, creditCardMetadata: { billId: "current" } };
  const older = { ...current, amount: 1, date: "2026-11-01", descriptionRaw: "Original",
    paymentData: { paymentMethod: "PIX", payer: { name: "Remetente " }, receiver: { name: "Outro Nome", routingNumber: "260" } },
    creditCardMetadata: { billId: "old" } };
  const got = recoverBankEvidence(current, { ...older, id: "unrelated", descriptionRaw: "Wrong" }, older);
  assert.equal(got.recovered, true);
  assert.equal(got.raw.amount, current.amount);
  assert.equal(got.raw.date, current.date);
  assert.equal(got.raw.creditCardMetadata.billId, "current");
  assert.equal(got.raw.descriptionRaw, "Original");
  assert.equal(got.raw.paymentData.receiver.routingNumber, undefined);
  assert.equal(bankEvidence(got.raw).metadata.payer.name, "Remetente");
  assert.equal(current.paymentData.payer, undefined);
});

test("cross-bank suggestions require reciprocal direction, evidence and cents, and report ambiguity", () => {
  const first = { sourceKey: "debit", institutionId: "xp", accountId: "one", date: "2026-11-03", amount: -400,
    currency: "BRL", direction: "DEBIT", bankStatus: "POSTED", explicitTransfer: true, accountType: "BANK", sameHolder: false };
  const second = { ...first, sourceKey: "credit", institutionId: "nubank", accountId: "two", amount: 400, direction: "CREDIT" };
  const duplicate = { ...second, sourceKey: "other-credit", accountId: "three" };
  const pending = { ...duplicate, sourceKey: "pending", bankStatus: "PENDING" };
  const metadata = bankEvidence({ paymentData: { paymentMethod: "PIX", referenceNumber: "exact-ref" } });
  const scores = new Map([["debit", metadata], ["credit", metadata], ["pending", metadata]]);
  assert.equal(suggestBankTransfers([first, second, duplicate, pending], scores).get("debit").matches[0].confidence, "alta");
  assert.equal(suggestBankTransfers([first, duplicate], scores).get("debit").matches.length, 0);
  scores.set("other-credit", metadata);
  const ambiguous = suggestBankTransfers([first, second, duplicate], scores).get("debit");
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.possibleOwnTransfer, false);
  assert.equal(ambiguous.matches.length, 2);
  assert.equal(suggestBankTransfers([first, second, duplicate], scores).get("credit").ambiguous, true);
});

test("MCP lists and details matching counterparties with the same masked metadata and owner restriction", async () => {
  const owner = "11111111-1111-4111-8111-111111111111";
  const raw = {
    institution: "nubank", id: "tx", accountId: "acct", date: "2026-11-03", type: "CREDIT",
    amount: 1127.63, currencyCode: "BRL", status: "PENDING", description: "Crédito",
    paymentData: { payer: { name: "Álvaro Teste", documentNumber: { type: "CPF", value: "111.222.333-44" } },
      receiver: { name: "Maria Teste" } },
  };
  const snapshot = { ownerId: owner, institution: "nubank", itemId: "item", complete: true,
    period: { start: "2026-11-01", end: "2026-11-30" },
    accounts: [{ id: raw.accountId, type: "BANK" }], bills: [], transactions: [raw] };
  const row = buildPluggyPreview(snapshot, { ownerId: owner, invoices: [], categories: [], cards: [], movements: [],
    people: [{ id: "person", name: "Alvaro Teste" }] }, null).movements[0];
  const dashboard = { movements: [{ ...row, institutionId: "nubank", bank: "Nubank",
    classification: {}, review: { state: "pending", reviewed: false } }] };
  const tools = harness({
    "./admin": {},
    "../pluggy/service": { pluggyDashboard: async () => dashboard },
  }, { PLUGGY_HUB_USER_ID: owner })("src/features/mcp/import-tools.ts");
  const context = { client: {}, userId: owner };
  for (const search of ["alvaro teste", "maria teste"]) {
    const list = await tools.runImportRead("hub_list_import_movements", {
      source: "pluggy", search, institution: "nubank", amountCents: 112763, offset: 0, limit: 1,
    }, context);
    assert.equal(list.total, 1);
    assert.equal(list.items[0].suggestedPerson.id, "person");
    assert.equal(list.items[0].personId, null);
    assert.equal(list.items[0].bankMetadata.payer.documentMasked, "••••44");
  }
  const detail = await tools.runImportRead("hub_get_import_movement", { sourceKey: row.sourceKey }, context);
  assert.equal(detail.bankMetadata.receiver.name, "Maria Teste");
  assert.doesNotMatch(JSON.stringify(detail), /111\.222\.333/);
  await assert.rejects(tools.runImportRead("hub_get_import_movement", { sourceKey: row.sourceKey },
    { client: {}, userId: "other" }), /indisponível/);
});

test("card invoice preview reproduces the XP reference and separates carried balance, charges, and purchases", () => {
  const payment = (id, paymentDate, amount) => ({ id, paymentDate, amount, currencyCode: "BRL", valueType: "FULL_PAYMENT" });
  const charge = (id, type, amount, additionalInfo) => ({ id, type, amount, additionalInfo, currencyCode: "BRL" });
  const movement = (id, description, amount) => ({ id, accountId: "card", creditCardMetadata: { billId: "nov" }, currencyCode: "BRL", status: "POSTED", type: amount < 0 ? "CREDIT" : "DEBIT", description, amount });
  const firstPayment = payment("oct-payment", "2026-10-09", 17471);
  const secondPayment = payment("nov-payment", "2026-11-10", 13188.7);
  const snapshot = {
    institution: "xp", itemId: "item", fetchedAt: "2026-11-25T12:00:00Z",
    accounts: [{ id: "card", type: "CREDIT", name: "XP", creditData: { balanceDueDate: "2026-12-10" }, balance: 29519.3 }],
    bills: [
      { accountId: "card", raw: { id: "oct", dueDate: "2026-10-10", totalAmount: 21975.73, totalAmountCurrencyCode: "BRL", payments: [firstPayment] } },
      { accountId: "card", raw: { id: "nov", dueDate: "2026-11-10", billClosingDate: "2026-11-03T00:00:00", totalAmount: 27971.82, totalAmountCurrencyCode: "BRL", payments: [firstPayment, secondPayment], financeCharges: [
        charge("carry", "OTHER", 4504.73, "Saldo em atraso"),
        charge("refinance", "OTHER", 604.67, "Encargos de refinanciamento"),
        charge("iof", "IOF", 28.57),
        charge("summary-interest", "OTHER", 900, "Juros de dívida encerrada"),
      ] } },
    ],
    transactions: [movement("a", "Mercado", 140), movement("b", "Pagamento da fatura", -17471), movement("c", "IOF", 28.57), movement("d", "Encargos de refinanciamento", 604.67), movement("e", "Juros rotativo", 29)],
    invoiceContext: [movement("a", "Mercado", 140), movement("f", "Compra em janela anterior", 50), movement("g", "Parcelamento de fatura", 1200)],
  };
  const hubCard = { id: "local", name: "XP", issuer: null, is_active: true, due_day: 5, last_four_digits: null };
  const official = { id: "official", credit_card_id: hubCard.id, due_date: "2026-11-10", reference_month: "2026-11-01", status: "paid", total_amount: 27800, paid_amount: 27800 };
  const preview = buildPluggyInvoicePreview(snapshot, [hubCard], [official], "2026-11-25");
  const [october, november, december] = preview;
  assert.deepEqual([october.totalCents, october.paidCents, october.outstandingCents], [2197573, 1747100, 450473]);
  assert.deepEqual([november.totalCents, november.paidCents, november.outstandingCents], [2797182, 1318870, 1478312]);
  assert.deepEqual([november.priorOutstandingCents, november.previousBalanceCents, november.financedBalanceCents], [450473, 450473, 120000]);
  assert.deepEqual([november.purchasesCents, november.feeCents, november.iofCents, november.interestCents], [19000, 60467, 2857, 2900]);
  assert.equal(november.match.state, "settled");
  assert.equal(november.match.totalCents, 2780000);
  assert.ok(november.alerts.some((alert) => /revisão histórica/.test(alert)));
  assert.equal(official.total_amount, 27800);
  assert.equal(december.sourceStatus, "provisional");
  assert.equal(december.totalCents, null);
  assert.equal(december.priorOutstandingCents, 1478312);
  assert.equal(december.outstandingCents, null);
  assert.equal(JSON.stringify(preview), JSON.stringify(buildPluggyInvoicePreview(snapshot, [hubCard], [official], "2026-11-25")));
});

test("an open cycle refresh replaces its provisional row and ambiguous payments remain separate", () => {
  const buildBill = (id, dueDate, amount, payments) => ({ accountId: "card", raw: { id, dueDate, totalAmount: amount, totalAmountCurrencyCode: "BRL", payments } });
  const snapshot = {
    institution: "nubank", itemId: "item", fetchedAt: "2026-11-22T12:00:00Z", transactions: [],
    accounts: [{ id: "card", type: "CREDIT", creditData: { balanceDueDate: "2026-12-10" } }],
    bills: [buildBill("nov", "2026-11-10", 600, [])],
  };
  const payment = (id, paymentDate, amount) => ({ id, paymentDate, amount, currencyCode: "BRL" });
  assert.equal(buildPluggyInvoicePreview(snapshot, [], [], "2026-11-22")[1].sourceStatus, "provisional");
  snapshot.bills.push(buildBill("dec", "2026-12-10", 950, [payment("previous", "2026-11-10", 500), payment("late", "2026-12-27", 200)]));
  snapshot.bills.push({ ...buildBill("dec", "2026-12-10", 1000, [payment("previous", "2026-11-10", 500), payment("late", "2026-12-27", 200)]), observedAt: "2026-11-23T15:00:00Z" });
  const [november, december] = buildPluggyInvoicePreview(snapshot, [], [], "2026-11-22");
  assert.equal(november.paidCents, 50000);
  assert.equal(december.sourceStatus, "reported");
  assert.equal(december.totalCents, 100000);
  assert.equal(december.paidCents, null);
  assert.equal(december.unassignedPayments.length, 1);
  assert.equal(december.unassignedPayments[0].amountCents, 20000);
});

test("equal payments with distinct external IDs across statements require explicit review", () => {
  const snapshot = {
    institution: "xp", itemId: "item", fetchedAt: "2026-11-25T12:00:00Z", transactions: [],
    accounts: [{ id: "card", type: "CREDIT" }],
    bills: ["2026-10-10", "2026-11-10"].map((dueDate, index) => ({ accountId: "card", raw: {
      id: `bill-${index}`, dueDate, totalAmount: 250, totalAmountCurrencyCode: "BRL",
      payments: [{ id: `duplicate-${index}`, amount: 120, paymentDate: "2026-10-10", currencyCode: "BRL" }],
    } })),
  };
  const [october, november] = buildPluggyInvoicePreview(snapshot, [], [], "2026-11-25");
  assert.equal(october.paidCents, null);
  assert.equal(november.paidCents, null);
  assert.equal(october.unassignedPayments.length + november.unassignedPayments.length, 2);
});

test("merchant learning matches a confirmed description ten months later, across banks and amounts", () => {
  const first = merchantMetadata({ descriptionRaw: "LJ RÉNNER 0182", amount: -189.90, date: "2026-11-20" }, "nubank");
  const second = merchantMetadata({ descriptionRaw: "COMPRA CARTÃO Renner 0193", amount: -249.90, date: "2027-09-20" }, "xp");
  const association = { id: "renner", name: "Renner", active: true, categoryId: "clothes", ...merchantEvidence(first) };
  const categories = [{ id: "clothes", name: "Vestuário", type: "expense" }];
  const result = recognizeMerchant(second, "expense", [association], new Map(), categories, { categoryId: null });
  assert.equal(result.status, "recognized");
  assert.equal(result.confidence, "alta");
  assert.equal(result.categoryId, "clothes");
  assert.equal(Object.hasOwn(result, "ownership"), false);
  assert.notEqual(normalizeMerchant("LJ RENNER MODAS 0128"), normalizeMerchant("LJ RENNER MOTORS 0128"));
  assert.equal(normalizeMerchant("Studio 54"), "studio 54");
  assert.equal(normalizeMerchant("Pedro Tião LTDA."), normalizeMerchant("Pedro Tiao"));
});

test("merchant recognition refuses generic processors, unsafe payment metadata and contradictory choices", () => {
  assert.equal(validCnpj("11.222.333/0001-81"), "11222333000181");
  assert.equal(validCnpj("11.222.333/0001-82"), null);
  assert.equal(validCnpj("12.ABC.345/01DE-35"), "12ABC34501DE35");
  const raw = merchantMetadata({ descriptionRaw: "MERCADO PAGO", paymentData: { receiver: { name: "Synthetic", documentNumber: { value: "11222333000181" } } } }, "xp");
  assert.equal(raw.cnpj, null);
  assert.throws(() => merchantEvidence(raw), /genérica/);
  const match = { id: "renner", name: "Renner", active: true, categoryId: "clothes", pattern: "renner" };
  const categories = [{ id: "clothes", name: "Vestuário", type: "expense" }, { id: "other", name: "Outras", type: "expense" }];
  const renner = merchantMetadata({ descriptionRaw: "Renner" }, "caixa");
  assert.equal(recognizeMerchant(renner, "expense", [match], new Map(), categories, { categoryId: "other" }).status, "conflict");
  const history = indexMerchantHistory([
    { pattern: "LJ RENNER 0182", kind: "expense", categoryId: "clothes" },
    { pattern: "LOJA RENNER 0175", kind: "expense", categoryId: "other" },
  ]);
  assert.equal(recognizeMerchant(renner, "expense", [], history, categories, { categoryId: null }).status, "conflict");
  const mccOnly = recognizeMerchant(merchantMetadata({ descriptionRaw: "Loja Exemplo", creditCardMetadata: { payeeMCC: 5651 } }, "xp"),
    "expense", [], new Map(), categories, { categoryId: null });
  assert.equal(mccOnly.confidence, "revisão");
  assert.equal(mccOnly.categoryId, "clothes");
  assert.equal(mccOnly.name, null);
  assert.equal(recognizeMerchant(renner, "expense", [{ ...match, active: false }], new Map(), categories, { categoryId: null }).status, "unidentified");
});
const {
  movementDisposition,
  inboxSummary,
  candidateConfidence,
  inboxComposition,
  inboxPeriodFromParams,
} = load("src/features/pluggy/inbox.ts");
const { organizzeHistory } = load("src/features/organizze/history.ts");
const owner = "11111111-1111-4111-8111-111111111111";
const itemId = "22222222-2222-4222-8222-222222222222";
const bank = "33333333-3333-4333-8333-333333333333";
const card = "44444444-4444-4444-8444-444444444444";
const tx = "55555555-5555-4555-8555-555555555555";
const tx2 = "66666666-6666-4666-8666-666666666666";
const period = { start: "2026-09-01", end: "2026-09-30" };
const config = {
  clientId: "FIXTURE_ID",
  clientSecret: "FIXTURE_SECRET",
  itemId,
  ownerId: owner,
};
const paged = (results, total = results.length, totalPages = 1, page = 1) => ({
  results,
  total,
  totalPages,
  page,
});
const accounts = [
  {
    id: bank,
    itemId,
    type: "BANK",
    name: "Conta sintética",
    currencyCode: "BRL",
    taxNumber: "FIXTURE_PRIVATE",
    number: "PRIVATE_NUMBER",
    balance: 2,
  },
  {
    id: card,
    itemId,
    type: "CREDIT",
    name: "Cartão sintético",
    currencyCode: "BRL",
    creditData: { balanceDueDate: "2026-09-30" },
  },
];
const movement = (id = tx, accountId = bank, amount = -12, type = "DEBIT") => ({
  id,
  accountId,
  amount,
  type,
  currencyCode: "BRL",
  date: "2026-09-03T00:00:00.000Z",
  status: "POSTED",
  description: "Compra sintética",
  category: "Groceries",
  providerId: "bank-original-id",
  creditCardMetadata: null,
});
function transport(overrides = {}) {
  const calls = [];
  return {
    calls,
    fetch: async (input, options) => {
      const url = new URL(input);
      calls.push({ url, options });
      assert.equal(url.origin, "https://api.pluggy.ai");
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      if (url.pathname === "/auth") {
        assert.equal(options.method, "POST");
        assert.equal(options.headers["X-API-KEY"], undefined);
        return Response.json({ apiKey: "FIXTURE_TOKEN" });
      }
      assert.equal(options.method, "GET");
      assert.equal(options.headers["X-API-KEY"], "FIXTURE_TOKEN");
      if (overrides[url.pathname]) return overrides[url.pathname](url, options);
      if (url.pathname === `/items/${itemId}`)
        return Response.json({
          id: itemId,
          status: "UPDATED",
          executionStatus: "SUCCESS",
          connector: { name: "MeuPluggy", isSandbox: false },
          oauthRedirectUri: "PRIVATE_OAUTH",
          error: { credentials: "PRIVATE_ERROR" },
        });
      if (url.pathname === "/accounts") return Response.json(paged(accounts));
      if (url.pathname === "/v2/transactions")
        return Response.json({
          results: [
            movement(
              url.searchParams.get("accountId") === bank ? tx : tx2,
              url.searchParams.get("accountId"),
              url.searchParams.get("accountId") === bank ? -12 : 12,
            ),
          ],
          next: null,
        });
      if (url.pathname === "/bills")
        return Response.json(
          paged([
            {
              id: tx,
              dueDate: "2026-09-30",
              totalAmount: 12,
              totalAmountCurrencyCode: "BRL",
              payments: [{ id: "payment-original", amount: 12 }],
            },
          ]),
        );
      throw new Error("Unexpected endpoint");
    },
  };
}
const refs = {
  ownerId: owner,
  categories: [],
  cards: [],
  invoices: [],
  movements: [
    {
      id: "manual-original",
      table: "accounts_payable",
      amountCents: 1200,
      date: "2026-09-03",
      description: "Compra sintética",
      ownership: "family",
      linkedTo: "Reembolso",
      createdOrigin: "manual",
    },
  ],
};

async function inboxFixture(overrides = {}, review = {}) {
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const row = buildPluggyPreview(snapshot, refs, null).movements[0];
  return {
    ...row,
    candidates: [],
    bank: "Banco sintético",
    institutionId: "nubank",
    review: {
      state: "new",
      categoryId: null,
      ownership: null,
      reviewed: false,
      ...review,
    },
    classification: { categoryId: null, ownership: null, ambiguous: false, ruleIds: [] },
    selectedCategoryId: null,
    selectedOwnership: null,
    changedAfterLink: false,
    ...overrides,
  };
}

test("financial inbox keeps settled purchases and income separate from unsafe movements", async () => {
  const row = await inboxFixture();
  assert.equal(movementDisposition(row).section, "inbox");
  assert.equal(movementDisposition(row).canPrepare, true);
  assert.equal(movementDisposition({ ...row, kind: "income" }).type, "Receita / crédito");
  for (const operationType of ["PIX", "TED", "DOC", "TEF", "TRANSFER"]) {
    const result = movementDisposition({ ...row, operationType });
    assert.equal(result.section, "pending");
    assert.equal(result.automatic, false);
    assert.equal(result.canPrepare, false);
  }
  assert.equal(
    movementDisposition({ ...row, requiresPaymentReview: true }).section,
    "pending",
  );
  assert.equal(
    movementDisposition({ ...row, description: "Pagamento de fatura" }).section,
    "pending",
  );
  assert.equal(movementDisposition({ ...row, bankStatus: "PENDING" }).section, "inbox");
  assert.equal(movementDisposition({ ...row, bankStatus: "PENDING" }).canPrepare, false);
  assert.equal(movementDisposition({ ...row, kind: "card_credit" }).section, "pending");
  for (const change of [
    { currency: "USD" },
    { amount: null },
    { amount: 0 },
    { date: "" },
    { kind: "unknown" },
  ])
    assert.equal(movementDisposition({ ...row, ...change }).section, "pending");
  assert.equal(row.selectedOwnership, null);
  const salary = {
    ...row,
    kind: "income",
    direction: "CREDIT",
    accountType: "BANK",
    operationType: "PORTABILIDADE_SALARIO",
    requiresPaymentReview: true,
  };
  assert.equal(movementDisposition(salary).section, "inbox");
  assert.equal(salary.selectedOwnership, null);
  assert.equal(
    movementDisposition({ ...salary, operationType: "PIX" }).section,
    "pending",
  );
});

test("same bank/date/value outranks text similarity, and different banks or account types are excluded", async () => {
  const { identifyBank } = load("src/features/imports/bank-identity.ts");
  assert.equal(identifyBank("Conta Mercadopago"), "mercado_pago");
  assert.equal(identifyBank("Cartão XP Visa Infinite"), "xp");
  assert.equal(identifyBank("XP ou Nubank"), null);
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const references = {
    ...refs,
    cards: [{ id: "card-hub", name: "XP Visa Infinite", issuer: "XP" }],
    movements: [
      { ...refs.movements[0], id: "other-bank", institutionId: "xp" },
      {
        ...refs.movements[0],
        id: "same-bank",
        institutionId: "nubank",
        description: "Texto diferente",
      },
      {
        ...refs.movements[0],
        id: "card-vs-bank",
        table: "credit_card_transactions",
        cardId: "card-hub",
      },
    ],
  };
  const row = buildPluggyPreview(snapshot, references, null).movements[0];
  assert.equal(row.candidates.length, 1);
  assert.equal(row.candidates[0].id, "same-bank");
  assert.equal(row.candidates[0].confidence.score, 90);
  assert.equal(row.candidates[0].confidence.label, "Alta");
  assert.equal(row.candidates[0].confidence.bankMatch, true);
});

test("Organizze bank references suggest a compatible hierarchy and preserve tags without assigning ownership", async () => {
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const references = {
    ...refs,
    movements: [],
    categories: [
      { id: "food", name: "Alimentação", type: "expense", parent_category_id: null },
    ],
  };
  const historical = {
    movements: [
      {
        sourceKey: "transaction:1",
        description: "Outra descrição",
        date: "2026-09-03",
        kind: "expense",
        amountCents: -1200,
        categoryId: "source-category",
        category: "Alimentação",
        categoryPath: "Alimentação",
        tags: ["Viagem"],
        account: "Conta Nubank",
        accountType: "BANK",
      },
    ],
    categories: [],
    tags: [],
    total: 1,
  };
  const row = buildPluggyPreview(snapshot, references, historical).movements[0];
  assert.equal(row.historical[0].confidence.score, 90);
  assert.equal(row.historySuggestion.categoryId, "food");
  assert.equal(row.historySuggestion.tags[0], "Viagem");
  assert.equal(row.ownership, null);
  assert.equal(row.kind, "expense");
  assert.equal(row.candidates.length, 0);
  historical.movements[0].account = "Conta XP";
  assert.equal(
    buildPluggyPreview(snapshot, references, historical).movements[0].historical.length,
    0,
  );
});

test("pagination preference persists per user, defaults old settings and rejects invalid modes", () => {
  const entries = new Map(),
    events = [];
  const window = {
    localStorage: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => entries.set(key, value),
      removeItem: (key) => entries.delete(key),
    },
    dispatchEvent: (event) => events.push(event),
  };
  const preferences = harness(
    {},
    {},
    {
      window,
      CustomEvent: class {
        constructor(type, options) {
          this.type = type;
          this.detail = options.detail;
        }
      },
    },
  )("src/features/settings/system-preferences.ts");
  assert.equal(preferences.loadSystemPreferences("alpha").paginationScroll, "top");
  preferences.saveSystemPreferences("alpha", {
    ...preferences.defaultSystemPreferences,
    paginationScroll: "bottom",
  });
  assert.equal(preferences.loadSystemPreferences("alpha").paginationScroll, "bottom");
  assert.equal(preferences.loadSystemPreferences("beta").paginationScroll, "top");
  preferences.saveSystemPreferences("alpha", {
    ...preferences.defaultSystemPreferences,
    paginationScroll: "bad-mode",
  });
  assert.equal(preferences.loadSystemPreferences("alpha").paginationScroll, "top");
  assert.equal(events[0].type, "hubvz:preferences-updated");
});

test("composition is disjoint, excludes ignored/linked items and counts only the supplied selection", async () => {
  const base = await inboxFixture({ accountType: "BANK", direction: "DEBIT" });
  const rows = [
    base,
    { ...base, kind: "income", direction: "CREDIT" },
    { ...base, accountType: "CREDIT" },
    { ...base, accountType: "CREDIT", direction: "CREDIT", kind: "card_credit" },
    { ...base, kind: "invoice_payment" },
    { ...base, review: { ...base.review, state: "reconciled" } },
  ];
  const result = inboxComposition(rows);
  assert.equal(result.expense, 1);
  assert.equal(result.income, 1);
  assert.equal(result.card, 1);
  assert.equal(result.review, 1);
  assert.equal(result.total, 4);
  assert.equal(result.ignored, 1);
  assert.equal(result.linked, 1);
  assert.equal(
    result.expense + result.income + result.card + result.review,
    result.total,
  );
  assert.equal(inboxComposition([rows[1]]).total, 1);
  assert.equal(inboxComposition([]).total, 0);
});

test("Dashboard period links validate dates and the financial inbox has one active navigation item", () => {
  assert.equal(
    inboxPeriodFromParams({ from: "2026-02-30", to: "2026-03-01" }),
    undefined,
  );
  assert.equal(
    inboxPeriodFromParams({ from: ["2026-11-01"], to: "2026-11-09" }),
    undefined,
  );
  assert.equal(
    inboxPeriodFromParams({ from: "2026-12-01", to: "2026-11-01" }),
    undefined,
  );
  assert.equal(inboxPeriodFromParams({}), undefined);
  assert.equal(
    inboxPeriodFromParams({ from: "2026-11-01", to: "2026-11-09" }).start,
    "2026-11-01",
  );
  assert.equal(inboxPeriodFromParams({ from: "", to: "" }).end, "");
  const nav = load("src/lib/navigation.ts");
  assert.equal(nav.getActiveNavigationGroup("/dashboard/imports/pluggy").id, "financial");
  assert.equal(
    nav.navigationItems.filter((item) =>
      nav.isNavigationItemActive(item, "/dashboard/imports/pluggy"),
    ).length,
    1,
  );
  assert.equal(nav.getActiveNavigationGroup("/dashboard/imports/organizze").id, "financial");
  assert.equal(nav.getActiveNavigationGroup("/dashboard").id, "financial");
});

test("only explicit non-expense operations are ignored automatically, without changing the review", async () => {
  const base = await inboxFixture();
  for (const change of [
    { kind: "invoice_payment" },
    ...[
      "PIX_INTERNO",
      "OWN_TRANSFER",
      "ESTORNO_TECNICO",
      "INFORMATIONAL",
      "APLICACAO",
      "RESGATE",
      "INVESTMENT_PURCHASE",
    ].map((operationType) => ({ operationType })),
  ]) {
    const row = { ...base, ...change };
    const original = JSON.stringify(row);
    const result = movementDisposition(row);
    assert.equal(result.section, "ignored");
    assert.equal(result.automatic, true);
    assert.equal(result.canPrepare, false);
    assert.equal(JSON.stringify(row), original);
  }
  assert.equal(
    movementDisposition({ ...base, operationType: "ESTORNO" }).automatic,
    false,
  );
  const manual = await inboxFixture({}, { state: "historical", reviewed: true });
  assert.equal(movementDisposition(manual).section, "ignored");
  assert.equal(movementDisposition(manual).automatic, false);
  const postponed = await inboxFixture({}, { state: "pending", reviewed: true });
  assert.equal(movementDisposition(postponed).section, "pending");
  assert.equal(
    movementDisposition({ ...postponed, kind: "invoice_payment" }).section,
    "pending",
  );
});

test("inbox counts and comparisons preserve linked items and never infer ownership", async () => {
  const row = await inboxFixture();
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const candidate = buildPluggyPreview(snapshot, refs, null).movements[0].candidates[0];
  assert.equal(candidate.amount, 12);
  assert.equal(candidate.date, "2026-09-03");
  assert.equal(candidateConfidence(row, candidate), "Baixa");
  assert.equal(candidate.confidence.bankMatch, null);
  assert.equal(candidateConfidence(row, { ...candidate, description: "Outra" }), "Baixa");
  assert.equal(
    candidateConfidence(row, { ...candidate, description: "Outra", date: "2026-09-06" }),
    "Baixa",
  );
  const match = { ...row, candidates: [candidate] };
  const linked = await inboxFixture(
    { candidates: [candidate], changedAfterLink: true },
    { state: "reconciled", targetId: "existing", reviewed: true },
  );
  const rows = [
    row,
    match,
    linked,
    { ...row, bankStatus: "PENDING" },
    { ...row, kind: "invoice_payment" },
  ];
  const counts = inboxSummary(rows);
  assert.equal(counts.inbox, 2);
  assert.equal(counts.reconciliation, 2);
  assert.equal(counts.pending, 0);
  assert.equal(counts.ignored, 1);
  assert.equal(counts.matches, 1);
  assert.equal(counts.new, 2);
  assert.equal(counts.classification, 3);
  assert.equal(counts.automatic, 1);
  assert.equal(movementDisposition(linked).label, "Origem alterada");
  assert.equal(row.selectedOwnership, null);
});

test("personal proxy uses only authentication POST and scoped GETs; keys stay server-side", async () => {
  const api = transport();
  const reader = createPluggyReader(config, api.fetch);
  const snapshot = await reader.sync(period);
  await reader.sync(period);
  assert.equal(api.calls.filter((call) => call.options.method === "POST").length, 1);
  assert.equal(snapshot.accounts.length, 2);
  assert.equal(snapshot.transactions.length, 2);
  assert.equal(snapshot.bills.length, 1);
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.transactions[0].providerId, "bank-original-id");
  for (const secret of [
    "FIXTURE_TOKEN",
    "FIXTURE_SECRET",
    "PRIVATE_OAUTH",
    "PRIVATE_ERROR",
  ])
    assert.equal(JSON.stringify(snapshot).includes(secret), false);
  const preview = buildPluggyPreview(snapshot, refs, null);
  assert.equal(JSON.stringify(preview).includes("PRIVATE_NUMBER"), false);
  assert.equal(JSON.stringify(preview).includes("FIXTURE_PRIVATE"), false);
});
test("v2 cursor is followed as an opaque query, not embedded inside after", async () => {
  const cursor = `?accountId=${bank}&after=opaque%2B%2F%3D`;
  const api = transport({
    "/accounts": () => Response.json(paged([accounts[0]])),
    "/v2/transactions": (url) =>
      Response.json(
        url.searchParams.has("after")
          ? { results: [movement(tx2)], next: null }
          : { results: [movement()], next: cursor },
      ),
  });
  const snapshot = await createPluggyReader(config, api.fetch).sync(period);
  assert.equal(snapshot.transactions.length, 2);
  assert.equal(api.calls.at(-1).url.search, cursor);
});
for (const next of [
  "https://evil.invalid/?after=x",
  `?accountId=${card}&after=x`,
  `?accountId=${bank}&accountId=${card}&after=x`,
  `?accountId=${bank}&after=x&dateFrom=2020-01-01`,
  `?accountId=${bank}&after=x&url=https://evil.invalid`,
])
  test(`unsafe cursor blocked: ${next.slice(0, 28)}`, async () => {
    const api = transport({
      "/accounts": () => Response.json(paged([accounts[0]])),
      "/v2/transactions": () => Response.json({ results: [movement()], next }),
    });
    await assert.rejects(
      createPluggyReader(config, api.fetch).sync(period),
      (error) => error.code === "unsafe_cursor",
    );
  });
test("repeated cursor/IDs cannot silently masquerade as complete", async () => {
  const api = transport({
    "/accounts": () => Response.json(paged([accounts[0]])),
    "/v2/transactions": () =>
      Response.json({ results: [movement()], next: `?accountId=${bank}&after=repeat` }),
  });
  await assert.rejects(createPluggyReader(config, api.fetch).sync(period), (error) =>
    ["transaction_scope_or_id", "cursor_cycle_or_limit"].includes(error.code),
  );
});
test("numbered pagination reads every account page and rejects count changes", async () => {
  const api = transport({
    "/accounts": (url) =>
      Response.json(
        paged(
          [accounts[Number(url.searchParams.get("page")) - 1]],
          2,
          2,
          Number(url.searchParams.get("page")),
        ),
      ),
  });
  assert.equal(
    (await createPluggyReader(config, api.fetch).sync(period)).accounts.length,
    2,
  );
  const changed = transport({
    "/accounts": (url) =>
      Response.json(
        paged(
          [accounts[0]],
          Number(url.searchParams.get("page")) === 1 ? 2 : 3,
          2,
          Number(url.searchParams.get("page")),
        ),
      ),
  });
  await assert.rejects(
    createPluggyReader(config, changed.fetch).sync(period),
    (error) => error.code === "pagination_changed",
  );
});
test("incomplete counts, foreign accounts and foreign transactions are blocked", async () => {
  for (const overrides of [
    { "/accounts": () => Response.json(paged([accounts[0]], 2)) },
    { "/accounts": () => Response.json(paged([{ ...accounts[0], itemId: owner }])) },
    {
      "/v2/transactions": () =>
        Response.json({ results: [movement(tx, owner)], next: null }),
    },
  ])
    await assert.rejects(
      createPluggyReader(config, transport(overrides).fetch).sync(period),
    );
});
test("unsupported optional bills warn, but authentication and rate limits do not become empty success", async () => {
  const optional = transport({ "/bills": () => new Response(null, { status: 404 }) });
  const snapshot = await createPluggyReader(config, optional.fetch).sync(period);
  assert.equal(snapshot.transactions.length, 2);
  assert.equal(snapshot.warnings.length, 1);
  for (const status of [401, 429]) {
    const api = transport({
      "/bills": () => new Response("PRIVATE upstream body", { status }),
    });
    await assert.rejects(
      createPluggyReader(config, api.fetch).sync(period),
      (error) =>
        error.code === `upstream_${status}` && !error.message.includes("PRIVATE"),
    );
  }
});

test("secondary product 403 is reported without bypass, while denied proxy access stops all data reads", async () => {
  const optional = transport({ "/bills": () => new Response(null, { status: 403 }) });
  const snapshot = await createPluggyReader(config, optional.fetch).sync(period);
  assert.equal(snapshot.transactions.length, 2);
  assert.equal(snapshot.unavailable[0].code, "upstream_403");
  assert.equal(snapshot.bills.length, 0);
  const denied = transport({
    [`/items/${itemId}`]: () => new Response(null, { status: 403 }),
  });
  await assert.rejects(
    createPluggyReader(config, denied.fetch).sync(period),
    (error) => error.code === "upstream_403",
  );
  assert.equal(
    denied.calls.some((call) => call.url.pathname === "/accounts"),
    false,
  );
});
test("only real Meu Pluggy proxy is accepted and invalid config never sends a request", async () => {
  for (const connector of [
    { name: "Nubank", isSandbox: false },
    { name: "MeuPluggy", isSandbox: true },
  ]) {
    const api = transport({
      [`/items/${itemId}`]: () => Response.json({ id: itemId, connector }),
    });
    await assert.rejects(
      createPluggyReader(config, api.fetch).sync(period),
      (error) => error.code === "not_meu_pluggy_proxy",
    );
    assert.equal(api.calls.length, 2);
  }
  assert.throws(
    () => createPluggyReader({ ...config, itemId: "../foreign" }),
    (error) => error.code === "not_configured",
  );
});
test("Organizze archive retains category hierarchy/tags/IDs and makes no insert plan", () => {
  const make = (entity, id, raw) => ({
    entity,
    sourceId: String(id),
    key: `${entity}:${id}`,
    raw: { id, ...raw },
    sources: [
      {
        task: { path: `/${entity === "category" ? "categories" : "transactions"}` },
        raw: { id, ...raw },
      },
    ],
  });
  const snapshot = {
    version: 1,
    source: "organizze",
    ownerId: owner,
    period,
    startedAt: "2026-10-22",
    tasks: [],
    receipts: [],
    errors: [],
    rejected: [],
    records: [
      make("category", 1, { name: "Casa", kind: "expenses" }),
      make("category", 2, { name: "Mercado", parent_id: 1, kind: "expenses" }),
      make("transaction", 3, {
        amount_cents: -1200,
        description: "Compra sintética",
        date: "2026-09-03",
        category_id: 2,
        tags: [{ name: "Mãe" }, "Referência"],
      }),
    ],
  };
  const before = JSON.stringify(snapshot);
  const history = organizzeHistory(snapshot);
  assert.equal(history.categories[1].parentId, "1");
  assert.equal(history.movements[0].sourceKey, "transaction:3");
  assert.equal(history.movements[0].category, "Mercado");
  assert.equal(history.tags.length, 2);
  assert.equal(JSON.stringify(snapshot), before);
  assert.equal(history.operations, undefined);
});
test("manual suggestions and historical categories do not assign ownership, link or create reimbursements", async () => {
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const history = {
    total: 1,
    categories: [],
    tags: ["Mãe"],
    movements: [
      {
        sourceKey: "transaction:99",
        kind: "expense",
        amountCents: -1200,
        date: "2026-09-04",
        category: "Categoria histórica",
        categoryId: "7",
        tags: ["Mãe"],
        account: "Conta antiga",
      },
    ],
  };
  const before = JSON.stringify({ snapshot, refs, history });
  const result = buildPluggyPreview(snapshot, refs, history);
  assert.equal(result.summary.financialWrites, 0);
  assert.equal(result.movements[0].ownership, null);
  assert.equal(result.movements[0].candidates[0].id, "manual-original");
  assert.equal(result.movements[0].candidates[0].linkedTo, "Reembolso");
  assert.equal(result.movements[0].category, "Groceries");
  assert.equal(result.movements[0].historical[0].category, "Categoria histórica");
  assert.equal(JSON.stringify({ snapshot, refs, history }), before);
});
test("card credits are not income; pending/foreign currency do not produce confident matches", async () => {
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  snapshot.transactions = [
    movement(tx, card, -12, "CREDIT"),
    { ...movement(tx2), status: "PENDING" },
    { ...movement(tx2), currencyCode: "USD" },
  ];
  const result = buildPluggyPreview(snapshot, refs, null);
  assert.equal(result.movements[0].kind, "card_credit");
  assert.equal(
    result.movements.every((row) => !row.candidates.length && row.ownership === null),
    true,
  );
});

function routeHarness({
  authenticated = true,
  correctOwner = true,
  env = {},
  backup = null,
} = {}) {
  const client = {
    auth: {
      getUser: async () => ({
        data: { user: authenticated ? { id: correctOwner ? owner : bank } : null },
        error: null,
      }),
    },
  };
  const calls = { sync: 0, saves: 0, references: 0 };
  const loader = harness(
    {
      "@/lib/supabase/server": { createClient: async () => client },
      "@/features/pluggy/backup": {
        latestPluggyBackup: async () => backup,
        savePluggyBackup: async () => {
          calls.saves++;
          return "fixture-backup";
        },
      },
      "@/features/pluggy/client": {
        PluggyError: class extends Error {},
        configuredPluggyReader: () => ({
          sync: async () => {
            calls.sync++;
            return backup.snapshot;
          },
        }),
      },
      "@/features/organizze/backup": { latestOrganizzeBackup: async () => null },
      "@/features/organizze/references": {
        loadOrganizzeReferences: async () => {
          calls.references++;
          return refs;
        },
      },
    },
    { PLUGGY_HUB_USER_ID: owner, ...env },
  );
  return { route: loader("src/app/api/pluggy/route.ts"), calls };
}
const request = (body, origin = "http://localhost:3190") =>
  new Request("http://localhost:3190/api/pluggy", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
test("route rejects unauthenticated/other-owner/CSRF/import requests before upstream or writes", async () => {
  for (const options of [{ authenticated: false }, { correctOwner: false }]) {
    const { route, calls } = routeHarness(options);
    assert.equal(
      (await route.POST(request({ action: "preview", period, nubankConfirmed: true })))
        .status,
      401,
    );
    assert.equal(calls.sync, 0);
  }
  const { route, calls } = routeHarness();
  assert.equal(
    (
      await route.POST(
        request(
          { action: "preview", period, nubankConfirmed: true },
          "https://foreign.invalid",
        ),
      )
    ).status,
    403,
  );
  for (const body of [
    { action: "confirm", period, nubankConfirmed: true },
    { action: "preview", period, nubankConfirmed: false },
    { action: "preview", period, nubankConfirmed: true, itemId: bank },
  ])
    assert.equal((await route.POST(request(body))).status, 400);
  assert.equal(calls.sync, 0);
  assert.equal(calls.saves, 0);
});
test("status exposes missing names only; preview saves local snapshot and never has a finance write client", async () => {
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const { route, calls } = routeHarness({
    backup: { snapshot, backupId: "fixture" },
    env: {
      PLUGGY_CLIENT_ID: "FIXTURE_PRIVATE_ID",
      PLUGGY_CLIENT_SECRET: "FIXTURE_PRIVATE_SECRET",
      PLUGGY_NUBANK_ITEM_ID: itemId,
    },
  });
  const status = await route.GET(new Request("http://localhost/api/pluggy"));
  assert.equal((await status.json()).configured, true);
  const result = await route.POST(
    request({ action: "preview", period, nubankConfirmed: true }),
  );
  assert.equal(result.status, 200);
  assert.equal(calls.sync, 1);
  assert.equal(calls.saves, 1);
  const body = await result.json();
  assert.equal(body.preview.summary.financialWrites, 0);
  assert.equal(JSON.stringify(body).includes("FIXTURE_PRIVATE"), false);
});
test("private backup roundtrip checks owner, connection, completeness and original records", async () => {
  const files = new Map();
  const fs = {
    mkdir: async () => {},
    writeFile: async (path, text, options) => {
      assert.equal(options.flag, "wx");
      files.set(path, text);
    },
    readdir: async () => [
      ...new Set([...files.keys()].map((path) => path.split(/[\\/]/).at(-2))),
    ],
    readFile: async (path) => files.get(path),
    stat: async (path) => ({ size: files.get(path).length }),
  };
  const backup = harness({ "node:fs/promises": fs })("src/features/pluggy/backup.ts");
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  await backup.savePluggyBackup(snapshot);
  const loaded = await backup.latestPluggyBackup(owner, itemId);
  assert.equal(JSON.stringify(loaded.snapshot), JSON.stringify(snapshot));
  assert.equal(await backup.latestPluggyBackup(bank, itemId), null);
  assert.equal(await backup.latestPluggyBackup(owner, bank), null);
  assert.throws(() =>
    backup.validatePluggySnapshot({ ...snapshot, complete: false }, owner, itemId),
  );
});

test("bill pagination preserves original payment IDs and every page", async () => {
  const api = transport({
    "/bills": (url) => {
      const page = Number(url.searchParams.get("page"));
      return Response.json(
        paged(
          [
            {
              id: page === 1 ? tx : tx2,
              payments: [{ id: `payment-${page}`, amount: 12 }],
            },
          ],
          2,
          2,
          page,
        ),
      );
    },
  });
  const snapshot = await createPluggyReader(config, api.fetch).sync(period);
  assert.equal(snapshot.bills.length, 2);
  assert.equal(snapshot.bills[1].raw.payments[0].id, "payment-2");
  assert.equal(api.calls.filter((call) => call.url.pathname === "/bills").length, 2);
});

test("card synchronization includes the two recent closing cycles without staging earlier movements", async () => {
  const selection = { start: "2026-10-11", end: "2026-11-25" };
  const olderBill = "44444444-4444-4444-8444-444444444444";
  const bills = [
    { id: tx, billClosingDate: "2026-11-03T00:00:00", dueDate: "2026-11-10" },
    { id: tx2, billClosingDate: "2026-10-01", dueDate: "2026-10-10" },
    { id: olderBill, billClosingDate: "2026-09-03", dueDate: "2026-09-10" },
  ];
  const earlier = {
    ...movement(tx, card),
    date: "2026-09-03T00:00:00.000Z",
    creditCardMetadata: { billId: tx2 },
  };
  const recent = {
    ...movement(tx2, card),
    date: "2026-10-25T00:00:00.000Z",
    creditCardMetadata: { billId: tx },
  };
  const next = `?accountId=${card}&after=cursor&dateFrom=2026-09-03&dateTo=2026-11-25`;
  const api = transport({
    "/bills": (url) => {
      assert.equal(url.searchParams.get("accountId"), card);
      return Response.json(paged(bills));
    },
    "/v2/transactions": (url) => {
      const bankAccount = url.searchParams.get("accountId") === bank;
      assert.equal(url.searchParams.get("dateFrom"), bankAccount ? selection.start : "2026-09-03");
      assert.equal(url.searchParams.get("dateTo"), selection.end);
      if (bankAccount)
        return Response.json({ results: [{ ...movement(), date: "2026-10-15" }], next: null });
      return Response.json(url.searchParams.get("after")
        ? { results: [recent], next: null }
        : { results: [earlier], next });
    },
  });

  const snapshot = await createPluggyReader(config, api.fetch).sync(selection);
  assert.deepEqual(snapshot.period, selection);
  assert.equal(snapshot.invoiceContext.length, 1);
  assert.equal(snapshot.invoiceContext[0].creditCardMetadata.billId, tx2);
  assert.equal(snapshot.transactions.length, 2);
  const preview = buildPluggyPreview(snapshot, refs, null);
  assert.equal(preview.bills[0].closingDate, "2026-11-03");
  assert.equal(preview.movements.some((row) => row.accountId === card && row.id === tx), false);
  assert.equal(api.calls.filter((call) => call.url.pathname === "/bills").length, 1);
  assert.equal(api.calls.filter((call) => call.url.pathname === "/v2/transactions").length, 3);
});

test("automatic statement context does not query more than 120 days or narrow a wider request", async () => {
  const selection = { start: "2026-10-11", end: "2026-11-25" };
  const bills = [
    { id: tx, billClosingDate: "2026-11-03" },
    { id: tx2, billClosingDate: "2026-02-01" },
    { id: "44444444-4444-4444-8444-444444444444", billClosingDate: "2026-01-01" },
  ];
  function api() {
    return transport({
      "/accounts": () => Response.json(paged([accounts[1]])),
      "/bills": () => Response.json(paged(bills)),
      "/v2/transactions": () => Response.json({ results: [], next: null }),
    });
  }
  const defaultReader = api();
  await createPluggyReader(config, defaultReader.fetch).sync(selection);
  assert.equal(defaultReader.calls.at(-1).url.searchParams.get("dateFrom"), "2026-07-29");
  const widerReader = api();
  await createPluggyReader(config, widerReader.fetch).sync({ ...selection, start: "2026-04-01" });
  assert.equal(widerReader.calls.at(-1).url.searchParams.get("dateFrom"), "2026-04-01");
});

test("one rejected API key is renewed once and successful reads resume", async () => {
  let requests = 0;
  const api = transport({
    [`/items/${itemId}`]: () =>
      ++requests === 1
        ? new Response(null, { status: 401 })
        : Response.json({
            id: itemId,
            status: "UPDATED",
            executionStatus: "SUCCESS",
            connector: { name: "Meu Pluggy", isSandbox: false },
          }),
  });
  const snapshot = await createPluggyReader(config, api.fetch).sync(period);
  assert.equal(snapshot.complete, true);
  assert.equal(api.calls.filter((call) => call.url.pathname === "/auth").length, 2);
});

test("explicit invoice payment/refund operations do not become a new expense or income", async () => {
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  snapshot.transactions = [
    { ...movement(), operationType: "PAGAMENTO_FATURA" },
    { ...movement(tx2, card, 12), operationType: "ESTORNO" },
  ];
  const preview = buildPluggyPreview(snapshot, refs, null);
  assert.equal(preview.movements[0].kind, "invoice_payment");
  assert.equal(preview.movements[1].kind, "card_credit");
  assert.equal(
    preview.movements.every((row) => !row.candidates.length && row.ownership === null),
    true,
  );
  assert.equal(preview.summary.financialWrites, 0);
});

test("history endpoint requires owner and can read the archive without finance tables or RPC", async () => {
  const snapshot = {
    version: 1,
    source: "organizze",
    ownerId: owner,
    period,
    startedAt: "2026-10-22",
    tasks: [],
    receipts: [],
    errors: [],
    rejected: [],
    records: [],
  };
  let reads = 0;
  for (const userId of [null, bank, owner]) {
    const route = harness(
      {
        "@/lib/supabase/server": {
          createClient: async () => ({
            auth: {
              getUser: async () => ({
                data: { user: userId ? { id: userId } : null },
                error: null,
              }),
            },
          }),
        },
        "@/features/organizze/backup": {
          latestOrganizzeBackup: async () => {
            reads++;
            return { snapshot };
          },
        },
      },
      { ORGANIZZE_HUB_USER_ID: owner },
    )("src/app/api/organizze/history/route.ts");
    const response = await route.GET();
    assert.equal(response.status, userId === owner ? 200 : 401);
  }
  assert.equal(reads, 1);
});

test("five institutions use one private application and reject reused/malformed proxy IDs", () => {
  const { pluggyConfig } = load("src/features/pluggy/config.ts");
  const env = {
    PLUGGY_CLIENT_ID: "fixture",
    PLUGGY_CLIENT_SECRET: "private",
    ORGANIZZE_HUB_USER_ID: owner,
    PLUGGY_NUBANK_ITEM_ID: itemId,
    PLUGGY_XP_ITEM_ID: bank,
    PLUGGY_SICREDI_ITEM_ID: card,
    PLUGGY_CAIXA_ITEM_ID: tx,
    PLUGGY_MERCADO_PAGO_ITEM_ID: tx2,
  };
  const settings = pluggyConfig(env);
  assert.equal(settings.items.length, 5);
  assert.equal(
    settings.items.every((bank) => bank.valid),
    true,
  );
  assert.equal(settings.ownerId, owner);
  const duplicated = pluggyConfig({ ...env, PLUGGY_XP_ITEM_ID: itemId });
  assert.equal(duplicated.items[0].valid, false);
  assert.equal(duplicated.items[1].valid, false);
  assert.equal(
    pluggyConfig({ ...env, PLUGGY_SICREDI_ITEM_ID: "../invalid" }).items[2].valid,
    false,
  );
});

test("five-bank fixtures collect independent products and share a single auth key", async () => {
  const { institutions } = load("src/features/pluggy/types.ts");
  const uuid = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
  const shared = { apiKey: "", expiresAt: 0, authenticating: null };
  let authCount = 0;
  const snapshots = [];
  for (let index = 0; index < institutions.length; index++) {
    const proxy = uuid(index + 1),
      account = uuid(index + 101),
      investment = uuid(index + 201);
    const read = async (input, options) => {
      const url = new URL(input);
      if (url.pathname === "/auth") {
        authCount++;
        assert.equal(options.method, "POST");
        return Response.json({ apiKey: "PRIVATE_SHARED_KEY" });
      }
      assert.equal(options.method, "GET");
      assert.equal(options.headers["X-API-KEY"], "PRIVATE_SHARED_KEY");
      if (url.pathname.startsWith("/items/"))
        return Response.json({
          id: proxy,
          status: "UPDATED",
          executionStatus: "SUCCESS",
          connector: { name: "MeuPluggy", isSandbox: false },
        });
      if (url.pathname === "/accounts")
        return Response.json(
          paged([
            {
              id: account,
              itemId: proxy,
              name: "Fixture",
              type: index === 0 ? "CREDIT" : "BANK",
              currencyCode: "BRL",
            },
          ]),
        );
      if (url.pathname === "/v2/transactions")
        return Response.json({
          results: [movement(uuid(index + 301), account, index === 0 ? 12 : -12)],
          next: null,
        });
      if (url.pathname === "/bills")
        return Response.json(paged([{ id: uuid(401), payments: [] }]));
      if (url.pathname === "/investments")
        return index === 1
          ? Response.json(
              paged([
                {
                  id: investment,
                  itemId: proxy,
                  name: "Position fixture",
                  balance: 42,
                  type: "EQUITY",
                  transactions: [{ id: uuid(501), type: "BUY", amount: 20 }],
                },
              ]),
            )
          : new Response(null, { status: 404 });
      if (url.pathname === `/investments/${investment}/transactions`)
        return Response.json(
          paged([
            { id: uuid(501), type: "BUY", amount: 20 },
            { id: uuid(502), type: "SELL", amount: 22 },
          ]),
        );
      throw new Error("Unapproved endpoint");
    };
    snapshots.push(
      await createPluggyReader(
        {
          ...config,
          itemId: proxy,
          institution: institutions[index].id,
          includeInvestments: true,
        },
        read,
        shared,
      ).sync(period),
    );
  }
  assert.equal(authCount, 1);
  assert.equal(
    snapshots.every(
      (snapshot) => snapshot.complete && snapshot.transactions.length === 1,
    ),
    true,
  );
  assert.equal(snapshots[0].bills.length, 1);
  assert.equal(snapshots[1].investments.length, 1);
  assert.equal(snapshots[1].investmentTransactions.length, 2);
  assert.equal(snapshots[2].unavailable[0].resource, "investments");
  assert.equal(JSON.stringify(snapshots).includes("PRIVATE_SHARED_KEY"), false);
});

test("investment pagination and parent scopes are validated independently of financial movements", async () => {
  const investment = "77777777-7777-4777-8777-777777777777";
  const api = transport({
    "/investments": (url) =>
      Response.json(
        paged(
          [{ id: Number(url.searchParams.get("page")) === 1 ? investment : tx2, itemId }],
          2,
          2,
          Number(url.searchParams.get("page")),
        ),
      ),
    [`/investments/${investment}/transactions`]: () =>
      Response.json(
        paged([{ id: tx, investmentId: investment, type: "BUY", amount: 12 }]),
      ),
    [`/investments/${tx2}/transactions`]: () => Response.json(paged([])),
  });
  const snapshot = await createPluggyReader(
    { ...config, includeInvestments: true },
    api.fetch,
  ).sync(period);
  assert.equal(snapshot.investments.length, 2);
  assert.equal(snapshot.investmentTransactions.length, 1);
  const invalid = transport({
    "/investments": () => Response.json(paged([{ id: investment, itemId: owner }])),
  });
  await assert.rejects(
    createPluggyReader({ ...config, includeInvestments: true }, invalid.fetch).sync(
      period,
    ),
    (error) => error.code === "investment_scope_mismatch",
  );
});

test("only confirmed rules classify; conflicting rules and unconfirmed historical tags never imply ownership", () => {
  const { matchRules, suggestRules } = load("src/features/pluggy/reconciliation.ts");
  const categories = [
    {
      id: "subscriptions",
      name: "Assinaturas",
      type: "expense",
      parent_category_id: null,
    },
    { id: "other", name: "Outro", type: "expense", parent_category_id: null },
  ];
  const rules = [
    {
      id: "r1",
      pattern: "microsoft",
      categoryId: "subscriptions",
      ownership: null,
      active: true,
    },
  ];
  const match = matchRules("MICROSOFT*365", "expense", rules, categories);
  assert.equal(match.categoryId, "subscriptions");
  assert.equal(match.ownership, null);
  assert.equal(matchRules("MICROSOFT", "income", rules, categories).categoryId, null);
  assert.equal(
    matchRules("MICROSOFT", "expense", [{ ...rules[0], active: false }], categories)
      .categoryId,
    null,
  );
  const conflict = matchRules(
    "MICROSOFT",
    "expense",
    [...rules, { ...rules[0], id: "r2", categoryId: "other", ownership: "family" }],
    categories,
  );
  assert.equal(conflict.categoryId, null);
  assert.equal(conflict.ownership, null);
  assert.equal(conflict.ambiguous, true);
  const history = {
    movements: [
      {
        description: "MICROSOFT",
        category: "Assinaturas",
        tags: ["Mãe"],
        kind: "expense",
      },
      {
        description: "MICROSOFT",
        category: "Assinaturas",
        tags: ["Trabalho"],
        kind: "expense",
      },
    ],
  };
  const proposal = suggestRules(history, categories)[0];
  assert.equal(proposal.count, 2);
  assert.equal(proposal.categoryId, "subscriptions");
  assert.equal(proposal.tags.length, 2);
  assert.equal(proposal.ownership, undefined);
});

test("inbox review requires an explicit valid canonical candidate and preserves unclassified ownership", async () => {
  const { validateReview } = load("src/features/pluggy/reconciliation.ts");
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const row = buildPluggyPreview(snapshot, refs, null).movements[0];
  const review = validateReview(
    row,
    {
      state: "reconciled",
      categoryId: null,
      ownership: null,
      targetId: "manual-original",
      target: "accounts_payable",
    },
    [],
  );
  assert.equal(review.targetId, "manual-original");
  assert.equal(review.ownership, null);
  assert.throws(() => validateReview(row, { ...review, targetId: "foreign" }, []));
  assert.throws(() => validateReview(row, { ...review, categoryId: "foreign" }, []));
  assert.throws(() => validateReview(row, { ...review, state: "new" }, []));
  assert.throws(() => validateReview({ ...row, kind: "invoice_payment" }, review, []));
});

test("staging uses the external source key, confirmed category rules and no financial payload", async () => {
  const { stageRows } = load("src/features/pluggy/queries.ts");
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const preview = buildPluggyPreview(snapshot, refs, null);
  const before = JSON.stringify(snapshot);
  const rows = stageRows(
    snapshot,
    preview,
    [
      {
        id: "rule",
        pattern: "compra",
        categoryId: "category",
        ownership: null,
        active: true,
      },
    ],
    [{ id: "category", name: "Mercado", type: "expense", parent_category_id: null }],
  );
  assert.equal(rows[0].sourceKey, `pluggy:${itemId}:${bank}:${tx}`);
  assert.equal(rows[0].categoryId, "category");
  assert.equal(rows[0].ownership, null);
  assert.equal(rows[0].raw.providerId, "bank-original-id");
  assert.equal(rows[0].target_entity_id, undefined);
  assert.equal(JSON.stringify(snapshot), before);
});

test("dashboard API checks owner/CSRF, refuses arbitrary items and requires explicit review confirmation", async () => {
  const env = {
    PLUGGY_HUB_USER_ID: owner,
    PLUGGY_CLIENT_ID: "fixture",
    PLUGGY_CLIENT_SECRET: "secret",
    PLUGGY_NUBANK_ITEM_ID: itemId,
  };
  const calls = { dashboard: 0, sync: 0, rpc: 0 };
  let signedIn = false;
  const fixture = { ready: true, banks: [], movements: [], rules: [], categories: [] };
  const loader = harness(
    {
      "@/lib/supabase/server": {
        createClient: async () => ({
          auth: {
            getUser: async () => ({
              data: { user: signedIn ? { id: owner } : null },
              error: null,
            }),
          },
          rpc: async () => {
            calls.rpc++;
            throw new Error("Unexpected mutation");
          },
        }),
      },
      "@/features/pluggy/service": {
        publicPluggyDashboard: dashboard => dashboard,
        pluggyDashboard: async () => {
          calls.dashboard++;
          return fixture;
        },
        syncPluggyBank: async () => {
          calls.sync++;
        },
        pluggyMessage: () => "Controlled failure",
      },
    },
    env,
  );
  const route = loader("src/app/api/pluggy/dashboard/route.ts");
  assert.equal(
    (await route.GET(new Request("http://localhost/api/pluggy/dashboard"))).status,
    401,
  );
  assert.equal(calls.dashboard, 0);
  signedIn = true;
  assert.equal(
    (await route.GET(new Request("http://localhost/api/pluggy/dashboard"))).status,
    200,
  );
  assert.equal(
    (
      await route.POST(
        request(
          { action: "sync", institution: "nubank", period },
          "https://foreign.invalid",
        ),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await route.POST(
        request({ action: "sync", institution: "nubank", period, itemId: bank }),
      )
    ).status,
    400,
  );
  assert.equal(
    (await route.POST(request({ action: "sync", institution: "unknown", period })))
      .status,
    400,
  );
  assert.equal(
    (await route.POST(request({ action: "sync", institution: "nubank", period: {} })))
      .status,
    400,
  );
  assert.equal(
    (await route.POST(request({ action: "review", confirm: false }))).status,
    400,
  );
  fixture.stagingPending = true;
  assert.equal((await route.POST(request({ action: "review", confirm: true }))).status, 409);
  assert.equal(calls.rpc, 0, "a stale preview cannot review an older stored source");
  fixture.stagingPending = false;
  assert.equal(
    (
      await route.POST(
        request({
          action: "review",
          confirm: true,
          sourceKey: "foreign",
          expectedUpdatedAt: "2026-10-23",
        }),
      )
    ).status,
    409,
  );
  assert.equal(calls.rpc, 0);
  assert.equal(calls.sync, 0);
  assert.equal(
    (await route.POST(request({ action: "sync", institution: "nubank", period }))).status,
    200,
  );
  assert.equal(calls.sync, 1);
});

test("optional daily endpoint denies missing/invalid secrets and isolates failure of one institution", async () => {
  const env = {
    CRON_SECRET: "PRIVATE_CRON",
    PLUGGY_HUB_USER_ID: owner,
    PLUGGY_CLIENT_ID: "fixture",
    PLUGGY_CLIENT_SECRET: "secret",
    PLUGGY_NUBANK_ITEM_ID: itemId,
    PLUGGY_XP_ITEM_ID: bank,
    PLUGGY_SICREDI_ITEM_ID: card,
    PLUGGY_CAIXA_ITEM_ID: tx,
    PLUGGY_MERCADO_PAGO_ITEM_ID: tx2,
  };
  const calls = [];
  let persisted;
  const route = harness(
    {
      "@/features/pluggy/sync-report": {
        preserveSyncReport: async (ownerId, report) => {
          assert.equal(ownerId, owner);
          persisted = report;
          return true;
        },
      },
      "@/features/pluggy/service": {
        defaultPluggyPeriod: () => period,
        syncPluggyBank: async (id) => {
          calls.push(id);
          if (id === "xp") throw new Error("PRIVATE_UPSTREAM");
          return { skipped: false };
        },
        pluggyMessage: () => "Controlled error",
      },
    },
    env,
  )("src/app/api/pluggy/sync/route.ts");
  assert.equal(
    (await route.GET(new Request("http://localhost/api/pluggy/sync"))).status,
    401,
  );
  assert.equal(
    (
      await route.GET(
        new Request("http://localhost/api/pluggy/sync", {
          headers: { authorization: "Bearer WRONG_SECRET" },
        }),
      )
    ).status,
    401,
  );
  assert.equal(calls.length, 0);
  assert.equal(persisted, undefined);
  const result = await route.GET(
    new Request("http://localhost/api/pluggy/sync", {
      headers: { authorization: "Bearer PRIVATE_CRON" },
    }),
  );
  const body = await result.json();
  assert.equal(calls.length, 5);
  assert.equal(body.results[1].status, "error");
  assert.equal(body.results[4].status, "read");
  assert.equal(body.financialWrites, 0);
  assert.equal(body.reportPersisted, true);
  assert.equal(persisted.results.length, 5);
  assert.ok(persisted.results.every((bank) => Date.parse(bank.finishedAt) >= Date.parse(bank.startedAt)));
  assert.equal(JSON.stringify(body).includes("PRIVATE"), false);
});

test("accumulated backups retain overlapping history and do not regress a newer provider version", async () => {
  const first = await createPluggyReader(config, transport().fetch).sync(period);
  first.fetchedAt = "2026-10-22T12:00:00Z";
  first.transactions[0].updatedAt = "2026-10-23T12:00:00Z";
  first.invoiceContext = [{ ...movement("99999999-9999-4999-8999-999999999999"), accountId: card }];
  const second = structuredClone(first);
  second.fetchedAt = "2026-10-23T12:00:00Z";
  second.accounts = [first.accounts[0]];
  second.invoiceContext = [];
  second.transactions = [
    { ...first.transactions[0], amount: -99, updatedAt: "2026-10-22T12:00:00Z" },
    movement("77777777-7777-4777-8777-777777777777"),
  ];
  second.bills = [];
  const names = [
    "2026-10-22T12-00-00-000Z-11111111-1111-4111-8111-111111111111",
    "2026-10-23T12-00-00-000Z-22222222-2222-4222-8222-222222222222",
  ];
  const values = new Map(
    names.map((name, index) => [name, JSON.stringify(index === 0 ? first : second)]),
  );
  const fs = {
    readdir: async () => names,
    stat: async () => ({ size: 1024 }),
    readFile: async (path) => values.get(path.split(/[\\/]/).at(-2)),
  };
  const { accumulatedPluggyBackup } = harness({ "node:fs/promises": fs })(
    "src/features/pluggy/backup.ts",
  );
  const result = await accumulatedPluggyBackup(owner, itemId);
  assert.equal(result.snapshot.transactions.length, 3);
  assert.equal(result.snapshot.transactions.find((row) => row.id === tx).amount, -12);
  assert.equal(result.snapshot.accounts.length, 2);
  assert.equal(result.snapshot.previousAccountIds[0], card);
  assert.equal(result.snapshot.bills.length, first.bills.length);
  assert.equal(result.snapshot.bills[0].observedAt, first.fetchedAt);
  assert.equal(result.snapshot.invoiceContext.length, 1);
  assert.equal(result.latestPeriod.end, period.end);
  assert.equal(await accumulatedPluggyBackup(bank, itemId), null);
});

test("card invoice preview API checks the owner before private reads and never enables writes", async () => {
  let signedIn = bank;
  let backupReads = 0;
  const queries = [];
  const route = harness({
    "@/lib/supabase/server": { createClient: async () => ({
      auth: { getUser: async () => ({ data: { user: { id: signedIn } }, error: null }) },
      from: (table) => ({ select: () => ({ eq: (column, id) => {
        assert.equal(column, "user_id");
        assert.equal(id, owner);
        queries.push(table);
        const order = () => ({ range: async () => ({ data: [], count: 0, error: null }) });
        return { is: () => ({ order }), order };
      } }) }),
    }) },
    "./backup": { accumulatedPluggyBackups: async (userId, itemIds) => {
      backupReads++;
      assert.equal(userId, owner);
      assert.equal(itemIds[0], itemId);
      return new Map();
    } },
    "./service": { pluggyToday: () => "2026-11-25" },
  }, { PLUGGY_HUB_USER_ID: owner, PLUGGY_XP_ITEM_ID: itemId })("src/app/api/pluggy/invoices/route.ts");
  assert.equal(route.POST, undefined);
  assert.equal((await route.GET()).status, 401);
  assert.equal(backupReads, 0);
  signedIn = owner;
  const response = await route.GET();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), { configured: true, invoices: [] });
  assert.equal(backupReads, 1);
  assert.deepEqual(queries.sort(), ["credit_card_invoices", "credit_cards"]);
});

test("five banks share one history scan, bounded downloads and strict owner isolation", async () => {
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const items = [itemId, bank, card, tx, tx2];
  const sources = items.map((item, index) => ({
    ...structuredClone(snapshot), itemId: item,
    accounts: snapshot.accounts.map(row => ({ ...row, itemId: item })),
    institution: ["nubank", "xp", "sicredi", "caixa", "mercado_pago"][index],
  }));
  const values = [...sources, ...sources, { ...sources[0], ownerId: bank }, { ...sources[0], complete: false }];
  const names = values.map((_, index) => `2026-11-${String(index + 1).padStart(2, "0")}T12-00-00-000Z-${owner}`);
  let lists = 0, reads = 0, active = 0, peak = 0;
  let fail = false;
  class StorageFailure extends Error {}
  const storage = {
    list: async () => { lists++; return [...names].reverse(); },
    read: async id => {
      reads++; active++; peak = Math.max(peak, active);
      try {
        await new Promise(resolve => setTimeout(resolve, id === names[0] ? 5 : 1));
        if (fail) throw new StorageFailure("Read failed");
        return JSON.stringify(values[names.indexOf(id)]);
      } finally { active--; }
    },
  };
  const { accumulatedPluggyBackups } = harness({
    "../imports/backup-storage": {
      usesRemoteImportBackups: () => true,
      remoteSnapshotStorage: async (source, user) => { assert.equal(source, "pluggy"); assert.equal(user, owner); return storage; },
      ImportBackupStorageError: StorageFailure,
    },
  })("src/features/pluggy/backup.ts");
  const result = await accumulatedPluggyBackups(owner, items);
  assert.equal(result.size, 5);
  assert.equal(lists, 1);
  assert.equal(reads, names.length, "12 snapshots, not 60 downloads for five banks");
  assert.equal(peak, 2, "bounded I/O, not one worker per snapshot");
  for (const [index, item] of items.entries()) {
    assert.equal(result.get(item).backupId, names[index + 5]);
    assert.equal(result.get(item).snapshot.ownerId, owner);
    assert.equal(result.get(item).snapshot.transactions.length, snapshot.transactions.length);
  }
  const before = reads;
  assert.equal((await accumulatedPluggyBackups(owner, [])).size, 0);
  assert.equal(reads, before);
  fail = true;
  await assert.rejects(accumulatedPluggyBackups(owner, items), StorageFailure);
});

test("incremental staging skips unchanged JSON and preserves explicit reviews and links", async () => {
  const { unstagedRows, stagePluggy } = load("src/features/pluggy/queries.ts");
  const row = {
    sourceKey: "source", institution: "xp", itemId, accountId: bank, accountType: "BANK",
    raw: { amount: -12, id: tx, nested: { status: "POSTED", date: "2026-11-15" } },
    categoryId: "food", ownership: null, ruleIds: [], fetchedAt: "new-date",
  };
  const entry = {
    sourceKey: row.sourceKey,
    origin: { institution: "xp", itemId, accountId: bank, accountType: "BANK" },
    latest: { nested: { date: "2026-11-15", status: "POSTED" }, id: tx, amount: -12 },
    review: { updatedAt: "previous-date", reviewed: false, categoryId: "food", ownership: null },
  };
  const check = (value = entry) => unstagedRows([row], new Map([[row.sourceKey, value]]));
  assert.equal(check().length, 0, "JSONB object order does not change the source");
  assert.equal(unstagedRows([row], new Map()).length, 1);
  assert.equal(check({ ...entry, latest: { ...entry.latest, amount: -20 } }).length, 1);
  assert.equal(check({ ...entry, origin: { ...entry.origin, institution: "caixa" } }).length, 1);
  assert.equal(check({ ...entry, review: { ...entry.review, categoryId: "other" } }).length, 1);
  const reviewed = { ...entry, review: { ...entry.review, reviewed: true, categoryId: "manual", ownership: "family", state: "reconciled", targetId: "canonical" } };
  const before = JSON.stringify(reviewed);
  assert.equal(check(reviewed).length, 0);
  assert.equal(JSON.stringify(reviewed), before);
  await stagePluggy({ rpc: () => { throw new Error("Empty batches must not write"); } }, []);
});

test("opening dashboard is read-only; refresh stages only changed rows and avoids a redundant ledger read", async () => {
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const calls = { scan: 0, ledger: 0, stage: [] };
  let changed = true;
  let persisted = true;
  const service = harness({
    "./config": { pluggyConfig: () => ({ ownerId: owner, credentialsPresent: true, items: [{ id: "nubank", name: "Nubank", itemId, valid: true }] }) },
    "./backup": { accumulatedPluggyBackups: async (user, items) => {
      assert.equal(user, owner); assert.equal(items[0], itemId); calls.scan++;
      return new Map([[itemId, { snapshot, latestPeriod: period }]]);
    } },
    "../organizze/backup": { latestOrganizzeBackup: async () => null },
    "../organizze/references": { loadOrganizzeReferences: async () => refs },
    "./queries": {
      loadPluggyLedger: async () => { calls.ledger++; return { ledger: [], rules: [], ready: true }; },
      stageRows: () => [{ sourceKey: "fixture" }],
      unstagedRows: rows => changed ? rows : [],
      stagePluggy: async (client, rows) => { calls.stage.push(rows.length); if (persisted) changed = false; },
    },
  })("src/features/pluggy/service.ts");
  await assert.rejects(service.pluggyDashboard({}, bank));
  assert.equal(calls.scan, 0);
  assert.equal((await service.pluggyDashboard({}, owner)).stagingPending, true);
  assert.equal(calls.ledger, 1);
  assert.equal(calls.stage.length, 0);
  assert.equal((await service.pluggyDashboard({}, owner, true)).stagingPending, false);
  assert.deepEqual(calls.stage, [1]);
  assert.equal(calls.ledger, 3);
  changed = false;
  await service.pluggyDashboard({}, owner, true);
  assert.equal(calls.ledger, 4, "unchanged refresh loads ledger only once");
  assert.equal(calls.stage.length, 1);
  changed = true;
  persisted = false;
  assert.equal((await service.pluggyDashboard({}, owner, true)).stagingPending, true, "RPC success alone cannot unlock a preview that still differs from storage");
});

test("recent bank-pending purchases are in the inbox without becoming settled expenses", async () => {
  const { pendingBankSummary } = load("src/features/pluggy/inbox.ts");
  const posted = await inboxFixture({ date: "2026-11-03" });
  const pending = { ...posted, date: "2026-11-14", bankStatus: "PENDING", accountType: "CREDIT" };
  assert.equal(movementDisposition(pending).section, "inbox");
  assert.equal(movementDisposition(pending).canPrepare, false);
  const summary = pendingBankSummary([posted, pending]);
  assert.equal(summary.count, 1);
  assert.equal(summary.cards, 1);
  assert.equal(summary.latest, "2026-11-14");
  assert.equal(pending.bankStatus, "PENDING");
});

test("bank status is independent of classification and pending purchases cannot be reconciled", async () => {
  const { bankStatusLabel, canClassifyMovement } = load("src/features/pluggy/inbox.ts");
  const { validateReview } = load("src/features/pluggy/reconciliation.ts");
  const row = await inboxFixture({ bankStatus: "PENDING", accountType: "CREDIT" });
  assert.equal(canClassifyMovement(row), true);
  assert.match(bankStatusLabel(row), /Fatura aberta/);
  assert.equal(validateReview(row, { state: "new", categoryId: "food", ownership: null, target: null, targetId: null }, ["food"]).categoryId, "food");
  assert.throws(() => validateReview(row, { state: "reconciled", categoryId: null, ownership: null, target: "credit_card_transactions", targetId: "existing" }, []), /pendência/);
  assert.equal(movementDisposition({ ...row, operationType: "PIX" }).section, "pending");
  assert.equal(movementDisposition({ ...row, operationType: "PAGAMENTO_FATURA", kind: "invoice_payment" }).section, "ignored");
});

test("historical rule batch requires repeated compatible categories, detects conflicts and preserves ownership", async () => {
  const { suggestRules } = load("src/features/pluggy/reconciliation.ts");
  const { historicalRuleOptions, previewClassificationRule } = load("src/features/pluggy/rule-preview.ts");
  const categories = [{ id: "services", name: "Serviços", type: "expense" }, { id: "income", name: "Serviços", type: "income" }];
  const history = { movements: [
    { description: "Microsoft", kind: "expense", category: "Serviços", date: "2026-10-06", tags: ["Família"] },
    { description: "Microsoft", kind: "expense", category: "Serviços", date: "2026-11-06", tags: [] },
  ] };
  const row = await inboxFixture({ description: "Microsoft 365", bankStatus: "PENDING" });
  const proposals = suggestRules(history, categories);
  const data = { rules: [], categories, proposals, movements: [row, { ...row, review: { ...row.review, reviewed: true } }] };
  const original = JSON.stringify(data);
  const options = historicalRuleOptions(data);
  assert.equal(options[0].eligible, true);
  assert.equal(options[0].preview.matched, 1);
  assert.equal(options[0].firstDate, "2026-10-06");
  assert.equal(options[0].lastDate, "2026-11-06");
  assert.equal(JSON.stringify(data), original);
  const rule = { pattern: "Microsoft", categoryId: "services", ownership: null };
  assert.equal(previewClassificationRule({ ...data, rules: [{ ...rule, pattern: "microsoft", id: "saved", active: true }] }, rule).existing, true);
  assert.equal(historicalRuleOptions({ ...data, proposals: [{ ...proposals[0], categoryId: null }] })[0].eligible, false);
  assert.equal(historicalRuleOptions({ ...data, proposals: [{ ...proposals[0], count: 1 }] })[0].eligible, false);
  const mixed = suggestRules({ movements: [...history.movements, { ...history.movements[0], kind: "income" }] }, categories);
  assert.equal(mixed[0].conflicts, true);
  assert.equal(historicalRuleOptions({ ...data, proposals: mixed })[0].eligible, false);
});

test("batch suggestions block overlapping patterns with different categories and unknown destinations", async () => {
  const { historicalRuleOptions } = load("src/features/pluggy/rule-preview.ts");
  const row = await inboxFixture({ description: "Microsoft 365" });
  const data = {
    movements: [row], rules: [], categories: [{ id: "a", type: "expense" }, { id: "b", type: "expense" }],
    proposals: [
      { pattern: "microsoft", categoryId: "a", count: 3, kind: "expense", conflicts: false },
      { pattern: "microsoft 365", categoryId: "b", count: 2, kind: "expense", conflicts: false },
    ],
  };
  assert.ok(historicalRuleOptions(data).every(item => !item.eligible && item.combinedConflict));
  assert.equal(historicalRuleOptions({ ...data, proposals: [{ ...data.proposals[0], categoryId: "foreign" }] })[0].eligible, false);
});

test("reader reports actual retrieval stages and pages, without claiming financial imports or a completed save", async () => {
  const api = transport();
  const events = [];
  const snapshot = await createPluggyReader(config, api.fetch).sync(period, value => events.push(value));
  assert.equal(snapshot.complete, true);
  assert.equal(events[0].phase, "connection");
  assert.ok(events.some(event => event.phase === "accounts"));
  assert.ok(events.some(event => event.phase === "transactions" && event.message.includes("página")));
  assert.ok(events.some(event => event.phase === "bills"));
  assert.ok(events.every((event, i) => event.percent < 100 && (!i || event.percent >= events[i - 1].percent)));
  assert.equal(JSON.stringify(events).includes(itemId), false);
  assert.equal(api.calls.filter(call => call.options.method !== "GET" && call.url.pathname !== "/auth").length, 0);
});

test("automatic daily read cannot skip a period not covered by the recent backup", async () => {
  let reads = 0, saves = 0;
  let covered = false;
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const service = harness({
    "./config": { pluggyConfig: () => ({ credentialsPresent: true, ownerId: owner, items: [{ id: "nubank", itemId, valid: true }] }) },
    "./backup": { latestPluggyBackup: async () => ({ snapshot: { ...snapshot, fetchedAt: new Date().toISOString(), period: { ...period, end: covered ? period.end : "2026-09-29" } } }), savePluggyBackup: async () => { saves++; } },
    "./client": { configuredPluggyReader: () => ({ sync: async () => { reads++; return snapshot; } }) },
  })("src/features/pluggy/service.ts");
  assert.equal((await service.syncPluggyBank("nubank", period, true)).skipped, false);
  assert.equal(reads, 1); assert.equal(saves, 1);
  covered = true;
  assert.equal((await service.syncPluggyBank("nubank", period, true)).skipped, true);
  assert.equal(reads, 1);
});

test("authenticated sync streams real progress and a final dashboard; foreign sessions and origins stay blocked", async () => {
  let signedIn = owner, fails = false, syncs = 0;
  const fixture = { financialWrites: 0, movements: [] };
  const route = harness({
    "@/lib/supabase/server": { createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: signedIn } }, error: null }) } }) },
    "@/features/pluggy/service": {
      publicPluggyDashboard: dashboard => dashboard,
      syncPluggyBank: async (_id, _period, _due, emit) => { syncs++; emit({ phase: "transactions", message: "Página recebida", percent: 30 }); if (fails) throw new Error("PRIVATE_PROVIDER_BODY"); },
      pluggyDashboard: async () => fixture,
      pluggyMessage: () => "Consulta interrompida; backup preservado.",
    },
  }, { PLUGGY_HUB_USER_ID: owner, PLUGGY_CLIENT_ID: "fixture", PLUGGY_CLIENT_SECRET: "fixture", PLUGGY_NUBANK_ITEM_ID: itemId })("src/app/api/pluggy/dashboard/route.ts");
  const request = (origin = "http://localhost") => new Request("http://localhost/api/pluggy/dashboard", { method: "POST", headers: { origin, Accept: "application/x-ndjson" }, body: JSON.stringify({ action: "sync", institution: "nubank", period }) });
  const { readSyncResponse } = load("src/features/pluggy/sync-progress.ts");
  assert.equal((await route.POST(request("https://evil.invalid"))).status, 403);
  signedIn = bank;
  assert.equal((await route.POST(request())).status, 401);
  assert.equal(syncs, 0);
  signedIn = owner;
  const events = [];
  const response = await route.POST(request());
  assert.match(response.headers.get("content-type"), /x-ndjson/);
  const result = await readSyncResponse(response, value => events.push(value));
  assert.equal(result.financialWrites, 0);
  assert.equal(events.at(-1).percent, 100);
  fails = true;
  const failedEvents = [];
  await assert.rejects(readSyncResponse(await route.POST(request()), value => failedEvents.push(value)), /backup preservado/);
  assert.equal(failedEvents.some(event => event.percent === 100), false);
});

test("stream client handles fragmented UTF-8, JSON compatibility, interrupted responses and provider errors", async () => {
  const { readSyncResponse } = load("src/features/pluggy/sync-progress.ts");
  const content = new TextEncoder().encode(JSON.stringify({ type: "progress", progress: { phase: "accounts", percent: 10, message: "Conexão" } }) + "\n" + JSON.stringify({ type: "result", data: { count: 2 } }) + "\n");
  const response = new Response(new ReadableStream({ start(controller) { for (const byte of content) controller.enqueue(new Uint8Array([byte])); controller.close(); } }), { headers: { "Content-Type": "application/x-ndjson" } });
  const events = [];
  assert.equal((await readSyncResponse(response, value => events.push(value))).count, 2);
  assert.equal(events[0].message, "Conexão");
  assert.equal((await readSyncResponse(Response.json({ count: 3 }), () => {})).count, 3);
  await assert.rejects(readSyncResponse(new Response('{"type":"progress","progress":{"percent":10,"message":"Consultando"}}\n', { headers: { "Content-Type": "application/x-ndjson" } }), () => {}), /interrompida/);
  await assert.rejects(readSyncResponse(Response.json({ error: "Entre no Hub" }, { status: 401 }), () => {}), /Entre novamente/);
});

test("import HTTP errors distinguish session, network/proxy pages and valid JSON without exposing parser errors", async () => {
  const { readImportJson, ImportHttpError } = load("src/features/imports/http-response.ts");
  assert.equal((await readImportJson(Response.json({ count: 2 }))).count, 2);
  await assert.rejects(readImportJson(new Response("<html>Proxy failure</html>", { status: 502, headers: { "Content-Type": "text/html" } })), /Tente atualizar a tela/);
  await assert.rejects(readImportJson(new Response("{broken", { headers: { "Content-Type": "application/json" } })), error => !error.message.includes("JSON") && error instanceof ImportHttpError);
  await assert.rejects(readImportJson(Response.json(null)), /resposta do servidor/);
  await assert.rejects(readImportJson(Response.json({ error: "ignored upstream message" }, { status: 401 })), error => error.status === 401 && /Entre novamente/.test(error.message));
  await assert.rejects(readImportJson(new Response("Limit", { status: 429 })), /Aguarde/);
  await assert.rejects(readImportJson(Response.json({ error: "Revisão desatualizada" }, { status: 409 })), /Revisão desatualizada/);
});

test("malformed sync streams fail clearly and release the reader without a fake success", async () => {
  const { readSyncResponse } = load("src/features/pluggy/sync-progress.ts");
  for (const raw of ['{broken\n', 'null\n', '{"type":"progress","progress":null}\n', '{"type":"progress","progress":{"percent":"60","message":"reading"}}\n', '{"type":"result","data":null}\n']) {
    const response = new Response(raw, { headers: { "Content-Type": "application/x-ndjson" } });
    const progress = [];
    await assert.rejects(readSyncResponse(response, value => progress.push(value)), /inválid|incompleta/);
    assert.equal(response.body.locked, false);
    assert.equal(progress.length, 0);
  }
});

test("partial payments and card statement components stay outside ordinary purchases and rules", async () => {
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  const purchase = { ...movement(tx, card, 12, "DEBIT"), operationType: "PAGAMENTO",
    creditCardMetadata: { billForecastDate: "2026-10" } };
  const specimens = [
    [purchase, "purchase", "expense"],
    [{ ...purchase, operationType: "OUTROS", description: "Saldo da fatura anterior" }, "previous_balance", "card_bill_component"],
    [{ ...purchase, operationType: "OPERACOES_CREDITO_CONTRATADAS_CARTAO", creditCardMetadata: { otherCreditsType: "REVOLVING_CREDIT" } }, "financed_balance", "card_bill_component"],
    [{ ...purchase, operationType: "OUTROS", operationTypeAdditionalInfo: "Juros de mora" }, "interest", "card_bill_component"],
    [{ ...purchase, operationType: "TARIFA", descriptionRaw: "IOF do rotativo" }, "iof", "card_bill_component"],
    [{ ...purchase, operationType: "TARIFA", creditCardMetadata: { feeType: "ANNUAL_FEE" } }, "fee", "card_bill_component"],
    [{ ...purchase, operationType: "pagamento-fatura", type: "CREDIT", amount: -80 }, "payment", "invoice_payment"],
    [{ ...purchase, operationType: null, description: "Pagamento recebido", type: "CREDIT", amount: -20 }, "payment", "invoice_payment"],
    [{ ...movement(), operationType: "BOLETO", description: "Pagamento parcial da fatura" }, "payment", "invoice_payment"],
    [{ ...movement(), operationType: "PIX", description: "Pagamento escola" }, null, "expense"],
    [{ ...purchase, operationType: "ESTORNO", type: "CREDIT", amount: -12 }, "credit", "card_credit"],
  ];
  const { canClassifyMovement } = load("src/features/pluggy/inbox.ts");
  const { validateReview } = load("src/features/pluggy/reconciliation.ts");
  const { stageRows } = load("src/features/pluggy/queries.ts");
  snapshot.transactions = specimens.map(([raw], index) => ({ ...raw, id: `event-${index}` }));
  const preview = buildPluggyPreview(snapshot, refs, null);
  const category = { id: "expenses", type: "expense", name: "Compras" };
  const staged = stageRows(snapshot, preview, [{ id: "rule", pattern: "compra", categoryId: category.id, active: true }], [category]);
  assert.equal(preview.movements[0].billForecastDate, "2026-10");
  assert.equal(staged[0].categoryId, category.id);
  for (const [index, [, component, kind]] of specimens.entries()) {
    const row = preview.movements[index];
    assert.equal(row.billComponent, component);
    assert.equal(row.kind, kind);
    if (kind === "expense") continue;
    assert.equal(row.candidates.length, 0);
    assert.equal(staged[index].categoryId, null);
    assert.equal(staged[index].pending, true);
    const review = { state: "new", categoryId: null, ownership: null };
    assert.equal(canClassifyMovement({ ...row, review }), false);
    assert.throws(() => validateReview(row, { ...review, state: "reconciled" }, []), /referência/);
  }
  const reviewed = { ...preview.movements[1], review: { state: "reconciled", targetId: "existing" } };
  assert.equal(movementDisposition(reviewed).section, "reconciliation");
  assert.equal(movementDisposition({ ...reviewed, review: { state: "pending" } }).type, "Saldo anterior");
});

test("equivalent card purchases across distinct cycles stay visible for review and cannot be linked across cycles", async () => {
  const snapshot = await createPluggyReader(config, transport().fetch).sync(period);
  snapshot.transactions = [{ ...movement(tx, card, 12, "DEBIT"), creditCardMetadata: { billId: tx2 } }];
  snapshot.bills = [{ accountId: card, raw: { id: tx2, dueDate: "2026-09-30" } }];
  const cardRefs = {
    ...refs,
    cards: [{ id: "hub-card", issuer: "Nubank", name: "Cartão de teste" }],
    invoices: [
      { id: "same-cycle", credit_card_id: "hub-card", due_date: "2026-09-30", total_amount: 12 },
      { id: "next-cycle", credit_card_id: "hub-card", due_date: "2026-10-30", total_amount: 12 },
    ],
    movements: ["same-cycle", "next-cycle"].map((invoiceId) => ({
      ...refs.movements[0], id: invoiceId, table: "credit_card_transactions", cardId: "hub-card", invoiceId,
    })),
  };
  const { validateReview } = load("src/features/pluggy/reconciliation.ts");
  const row = buildPluggyPreview(snapshot, cardRefs, null).movements[0];
  assert.equal(row.candidates.length, 2);
  assert.equal(row.candidates.find(({ id }) => id === "next-cycle").invoiceCycleConflict, true);
  assert.equal(row.candidates.find(({ id }) => id === "same-cycle").linkedTo, "Reembolso");
  const review = { state: "reconciled", categoryId: null, ownership: null, target: "credit_card_transactions" };
  assert.throws(() => validateReview(row, { ...review, targetId: "next-cycle" }, []), /Vencimento da fatura divergente/);
  assert.equal(validateReview(row, { ...review, targetId: "same-cycle" }, []).targetId, "same-cycle");
});
