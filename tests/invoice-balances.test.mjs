import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/features/invoices/types.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { invoiceOutstanding, summarizeInvoiceBalances } = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`
);

test("official invoice overview counts partial payments and shows only the outstanding balances", () => {
  const partial = { status: "partial", due_date: "2026-12-10", total_amount: 2421.96, paid_amount: 1310.21 };
  const overdue = { status: "overdue", due_date: "2026-11-10", total_amount: 652.30, paid_amount: 503.12 };
  const paid = { status: "paid", due_date: "2026-10-10", total_amount: 800.50, paid_amount: 800.50 };
  const cancelled = { status: "cancelled", due_date: "2026-10-15", total_amount: 700, paid_amount: 99 };
  const canceled = { ...cancelled, status: "canceled" };
  const result = summarizeInvoiceBalances([partial, overdue, paid, cancelled, canceled]);
  assert.equal(result.openTotal, 1111.75);
  assert.equal(result.overdueTotal, 149.18);
  assert.equal(result.paidAmount, 2613.83);
  assert.equal(result.nextDue, overdue);
});

test("an invoice overpayment is never displayed as a negative balance", () => {
  assert.equal(invoiceOutstanding({ total_amount: 8.05, paid_amount: 8.20 }), 0);
  assert.equal(invoiceOutstanding({ total_amount: 8.05, paid_amount: 8.00 }), 0.05);
});

const root = fileURLToPath(new URL("../src/", import.meta.url));
const modules = new Map();
function loadSource(path) {
  if (modules.has(path)) return modules.get(path).exports;
  const sourceModule = { exports: {} };
  modules.set(path, sourceModule);
  const { outputText } = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const requireSource = (specifier) => loadSource(specifier.startsWith("@/")
    ? resolve(root, `${specifier.slice(2)}.ts`)
    : resolve(dirname(path), `${specifier}.ts`));
  vm.runInNewContext(outputText, { console, module: sourceModule, exports: sourceModule.exports, require: requireSource }, { filename: path });
  return sourceModule.exports;
}

test("bank statement total survives both card purchase and reimbursement recalculations", async () => {
  const { recalculateInvoiceTotal: recalculateCard } = loadSource(resolve(root, "features/invoices/auto-invoices.ts"));
  const { recalculateInvoiceTotal: recalculateReimbursement } = loadSource(resolve(root, "features/reimbursements/queries.ts"));
  const invoice = { id: "invoice", status: "partial", total_amount: 245.90, pluggy_statement: { sourceKey: "bank-cycle" } };
  let invoiceReads = 0;
  const client = { from(table) {
    assert.equal(table, "credit_card_invoices");
    invoiceReads++;
    const query = {
      select(columns) { assert.match(columns, /pluggy_statement/); return query; },
      eq: () => query,
      is: () => query,
      single: async () => ({ data: invoice, error: null }),
    };
    return query;
  } };
  assert.equal((await recalculateCard(client, "owner", invoice.id, { includePaid: true })).totalAmount, invoice.total_amount);
  assert.equal((await recalculateReimbursement(client, "owner", invoice.id)).totalAmount, invoice.total_amount);
  assert.equal(invoiceReads, 2);
});

test("manual invoice payment checks current bank ownership before any ledger write", async () => {
  const { registerInvoicePayment } = loadSource(resolve(root, "features/invoices/queries.ts"));
  const client = { from(table) {
    assert.equal(table, "credit_card_invoices", "must reject before writing a payable");
    const query = {
      select(columns) { assert.match(columns, /pluggy_statement/); return query; },
      eq: () => query,
      is: () => query,
      single: async () => ({ data: { pluggy_statement: { sourceKey: "bank-cycle" } }, error: null }),
    };
    return query;
  } };
  const staleInvoice = { id: "invoice", pluggy_statement: null };
  const result = await registerInvoicePayment(client, "owner", staleInvoice, 100, "2026-11-22");
  assert.equal(result.data, null);
  assert.match(result.error.message, /conciliação do Meu Pluggy/);
});

test("cash availability counts imported payments by date without a second linked payable", async () => {
  const { checkCashAvailabilityForPayment } = loadSource(resolve(root, "features/linked-entries/queries.ts"));
  const data = {
    income_sources: [{ amount: 500 }],
    accounts_payable: [
      { amount: 150, source_type: "invoice_payment", credit_card_invoice_id: "bank-invoice" },
      { amount: 70, source_type: "manual", credit_card_invoice_id: null },
    ],
    credit_card_invoices: [
      { id: "bank-invoice", paid_at: "2026-11-05T00:00:00Z", paid_amount: 150, pluggy_statement: { payments: [
        { id: "a", date: "2026-10-25", amountCents: 5000 },
        { id: "b", date: "2026-11-05", amountCents: 10000 },
      ] } },
      { id: "manual-invoice", paid_at: "2026-10-26T00:00:00Z", paid_amount: 30, pluggy_statement: null },
    ],
  };
  const client = { from(table) {
    const query = {
      select: () => query, eq: () => query, gte: () => query, lte: () => query, is: () => query, in: () => query,
      or(filters) { assert.match(filters, /pluggy_statement\.not\.is\.null/); return query; },
      then(onResolve) { return Promise.resolve({ data: data[table], error: null }).then(onResolve); },
    };
    return query;
  } };
  const result = await checkCashAvailabilityForPayment(client, "owner", 200, "2026-10-26");
  assert.equal(result.error, null);
  assert.equal(result.data.outflows, 150);
  assert.equal(result.data.available, 350);
  assert.equal(result.data.hasEnough, true);
});
