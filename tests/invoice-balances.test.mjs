import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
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
