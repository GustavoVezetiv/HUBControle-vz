import { createHash } from "node:crypto";
import { calculateInvoiceCycleForReferenceMonth } from "../invoices/auto-invoices";
import type { PluggyInvoicePreview } from "../pluggy/invoice-reconciliation";
import type { PluggyInvoiceSource } from "../pluggy/invoice-source";

const protectedStatus = new Set(["paid", "canceled", "cancelled"]);

export const isPluggyInvoiceKey = (key: string) =>
  /^pluggy:[a-f0-9-]{36}:[a-f0-9-]{36}:bill:[a-f0-9-]{36}$/i.test(key);

export function pluggyStatement(cycle: PluggyInvoicePreview) {
  if (cycle.sourceStatus !== "reported" || cycle.sourceConflict || cycle.unassignedPayments.length ||
      cycle.totalCents === null || cycle.paidCents === null || cycle.outstandingCents === null ||
      !isPluggyInvoiceKey(cycle.sourceKey)) return null;

  const evidence = {
    sourceKey: cycle.sourceKey,
    dueDate: cycle.dueDate,
    closingDate: cycle.closingDate,
    totalCents: cycle.totalCents,
    paidCents: cycle.paidCents,
    previousBalanceCents: cycle.previousBalanceCents,
    priorOutstandingCents: cycle.priorOutstandingCents,
    financedBalanceCents: cycle.financedBalanceCents,
    purchasesCents: cycle.purchasesCents,
    interestCents: cycle.interestCents,
    iofCents: cycle.iofCents,
    feeCents: cycle.feeCents,
    payments: cycle.payments,
  };
  return {
    ...evidence,
    fingerprint: createHash("sha256").update(JSON.stringify(evidence)).digest("hex"),
    capturedAt: cycle.capturedAt,
  };
}

export function preparePluggyInvoice(
  item: { sourceKey: string; creditCardId?: string; expectedUpdatedAt: string | null },
  source: PluggyInvoiceSource,
) {
  const cycle = source.invoices.find((row) => row.sourceKey === item.sourceKey);
  const statement = cycle ? pluggyStatement(cycle) : null;
  if (!cycle || !statement || item.expectedUpdatedAt !== statement.fingerprint) {
    throw new Error("Ciclo provisório, divergente ou alterado. Confira o extrato e a versão antes de preparar.");
  }
  const card = source.cards.find((row) => row.id === item.creditCardId && row.id === cycle.matchedCardId);
  if (!card) throw new Error("Confirme o cartão do Hub correspondente ao ciclo informado.");

  const sameDueDate = source.official.filter((row) => row.credit_card_id === card.id && row.due_date === cycle.dueDate);
  if (sameDueDate.length > 1) throw new Error("Há mais de uma fatura oficial para o vencimento informado.");
  const official = sameDueDate.at(0);
  if (official && (official.archived_at || protectedStatus.has(official.status))) {
    throw new Error("Fatura quitada, cancelada ou arquivada exige revisão histórica no módulo oficial.");
  }
  if (official && Math.round(Number(official.paid_amount) * 100) > statement.paidCents) {
    throw new Error("Os pagamentos registrados no Hub superam o total validado na origem.");
  }

  let referenceMonth = official?.reference_month ?? (cycle.closingDate ? `${cycle.closingDate.slice(0, 7)}-01` : null);
  if (!referenceMonth) {
    const dueMonth = `${cycle.dueDate.slice(0, 7)}-01`;
    const previous = new Date(`${dueMonth}T12:00:00Z`);
    previous.setUTCMonth(previous.getUTCMonth() - 1);
    referenceMonth = [dueMonth, previous.toISOString().slice(0, 10)]
      .find((month) => calculateInvoiceCycleForReferenceMonth(card, month).due_date === cycle.dueDate) ?? null;
  }
  if (!referenceMonth || source.official.some((row) => row.credit_card_id === card.id &&
      row.reference_month === referenceMonth && row.id !== official?.id)) {
    throw new Error("Referência do ciclo divergente. Confira o dia de fechamento e as faturas existentes.");
  }
  const invoice = {
    cardId: card.id, cardVersion: card.updated_at, referenceMonth,
    targetId: official?.id ?? null, targetVersion: official?.updated_at ?? null, statement,
  };
  return {
    operation: { source: "pluggy_invoice", sourceKey: cycle.sourceKey, expectedUpdatedAt: statement.fingerprint, invoice },
    review: {
      sourceKey: cycle.sourceKey, action: official ? "update_invoice" : "create_invoice",
      creditCard: card.name, targetId: official?.id ?? null,
      before: official ? { status: official.status, dueDate: official.due_date, closingDate: official.closing_date,
        totalCents: Math.round(official.total_amount * 100), paidCents: Math.round(official.paid_amount * 100), paidAt: official.paid_at } : null,
      after: { referenceMonth, ...statement, outstandingCents: cycle.outstandingCents },
      financialWrites: [{ module: "credit_card_invoices", action: official ? "update" : "create" }],
    },
  };
}
