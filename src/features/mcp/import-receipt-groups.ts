import type { AppSupabaseClient } from "@/features/shared/types";
import type { PluggyDashboard } from "../pluggy/service";
import { receiptAmountCents, receiptSource, receivedIncomes, recordedReceiptDate } from "./import-receipts";
import { redactBankText } from "../pluggy/bank-metadata";

type Context = { client: AppSupabaseClient; userId: string };
type Movement = PluggyDashboard["movements"][number];
type CreditSelection = { sourceKey: string; expectedUpdatedAt: string | null };
type Credit = { sourceKey: string; expectedUpdatedAt: string; sourceDate: string; amountCents: number };

export type ReceiptGroupOperation = {
  credits: Credit[];
  receipts: { id: string; expectedUpdatedAt: string; recordedDate: string; amountCents: number }[];
  reason: string;
};

function sourceVersion(movement: Movement | undefined, selection: CreditSelection) {
  const source = receiptSource(movement);
  const version = movement?.review.updatedAt;
  if (!source || !version || version !== selection.expectedUpdatedAt) return null;
  return { sourceKey: selection.sourceKey, expectedUpdatedAt: version, ...source };
}

export function receiptGroupSourcesStillMatch(dashboard: PluggyDashboard, group: ReceiptGroupOperation) {
  return group.credits.every((credit) => {
    const current = sourceVersion(dashboard.movements.find((row) => row.sourceKey === credit.sourceKey), credit);
    return current?.sourceDate === credit.sourceDate && current.amountCents === credit.amountCents;
  });
}

export async function prepareReceiptGroup(
  ctx: Context,
  dashboard: PluggyDashboard,
  selection: CreditSelection & { additionalSources?: CreditSelection[]; receiptIds?: string[]; reconciliationReason?: string },
) {
  const sources = [selection, ...(selection.additionalSources ?? [])];
  const receiptIds = selection.receiptIds ?? [];
  const reason = selection.reconciliationReason?.trim() ?? "";
  if (sources.length > 20 || receiptIds.length < 1 || receiptIds.length > 20 ||
      (sources.length === 1) === (receiptIds.length === 1) || reason.length < 3 || reason.length > 300 ||
      new Set(sources.map(({ sourceKey }) => sourceKey)).size !== sources.length ||
      new Set(receiptIds.map((id) => id.toLowerCase())).size !== receiptIds.length) {
    throw new Error("Selecione um crédito para vários recebimentos ou vários créditos para um recebimento e informe a justificativa.");
  }
  const credits = sources.map((source) => {
    const verified = sourceVersion(dashboard.movements.find((row) => row.sourceKey === source.sourceKey), source);
    if (!verified) throw new Error("Selecione créditos bancários liquidados, em BRL, sem vínculo anterior e com as versões atuais.");
    return verified;
  });
  const targets = new Set(receiptIds.map((id) => id.toLowerCase()));
  if (dashboard.movements.some(({ review }) => (review.target === "income_sources" && targets.has(review.targetId ?? "")) ||
    review.receiptGroup?.receiptIds.some((id) => targets.has(id)))) {
    throw new Error("Um recebimento já está vinculado a outra movimentação Meu Pluggy.");
  }

  const { data, error } = await receivedIncomes(ctx).in("id", receiptIds);
  if (error || data?.length !== receiptIds.length) throw new Error("Há recebimento indisponível, arquivado ou ainda não liquidado.");
  const reviewedReceipts = data.map((receipt) => {
    const recordedDate = recordedReceiptDate(receipt);
    const amountCents = receiptAmountCents(receipt.amount);
    if (!recordedDate || !amountCents || !receipt.updated_at) throw new Error("O recebimento não tem data, valor ou versão conferível.");
    return {
      id: receipt.id, expectedUpdatedAt: receipt.updated_at, recordedDate, amountCents,
      name: redactBankText(receipt.name), linkedReimbursement: Boolean(receipt.linked_reimbursement_id),
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const totalCents = credits.reduce((sum, credit) => sum + credit.amountCents, 0);
  if (!Number.isSafeInteger(totalCents) || totalCents !== reviewedReceipts.reduce((sum, receipt) => sum + receipt.amountCents, 0)) {
    throw new Error("A soma dos créditos deve ser igual à dos recebimentos selecionados, em centavos.");
  }
  const receipts = reviewedReceipts.map(({ id, expectedUpdatedAt, recordedDate, amountCents }) => ({ id, expectedUpdatedAt, recordedDate, amountCents }));
  const creditEvidence = credits.map(credit => {
    const row = dashboard.movements.find(row => row.sourceKey === credit.sourceKey);
    return { ...credit, bankMetadata: row?.bankMetadata, suggestedPerson: row?.suggestedPerson };
  });
  return {
    group: { credits, receipts, reason } satisfies ReceiptGroupOperation,
    review: {
      sourceKey: selection.sourceKey, action: "link_receipts_group", credits: creditEvidence, receipts: reviewedReceipts,
      totalCents, reason, financialWrites: 0, reimbursementDeduction: 0,
    },
  };
}
