import type { AppSupabaseClient } from "@/features/shared/types";
import type { PluggyDashboard } from "../pluggy/service";
import { redactBankText } from "../pluggy/bank-metadata";

type Context = { client: AppSupabaseClient; userId: string };
type Movement = Pick<PluggyDashboard["movements"][number], "accountType" | "amount" | "bankStatus" | "currency" | "date" | "direction" | "kind" | "operationType" | "review"> &
  Partial<Pick<PluggyDashboard["movements"][number], "sameHolder" | "transferSuggestion" | "suggestedPerson">>;

export type ReceiptOperation = {
  id: string;
  version: string;
  sourceDate: string;
  recordedDate: string;
  amountCents: number;
  reason: string;
};

const columns = "id,name,amount,received_date,received_at,updated_at,inflow_kind,linked_reimbursement_id,person_id" as const;

function dateOnly(value?: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString().slice(0, 10) === value ? value : null;
}

export function recordedReceiptDate(receipt: { received_date: string | null; received_at: string | null }) {
  if (receipt.received_date) return dateOnly(receipt.received_date);
  return receipt.received_at && Number.isFinite(Date.parse(receipt.received_at))
    ? new Date(receipt.received_at).toISOString().slice(0, 10) : null;
}

export function receiptAmountCents(value: number | null) {
  const amount = typeof value === "number" ? Math.round(value * 100) : 0;
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

export function receiptSource(row?: Movement) {
  if (!row || row.accountType !== "BANK" || row.kind !== "income" || row.direction !== "CREDIT" ||
    row.bankStatus !== "POSTED" || row.currency !== "BRL" || row.review.targetId || row.sameHolder ||
    row.transferSuggestion?.possibleOwnTransfer || row.transferSuggestion?.ambiguous ||
    ["PAGAMENTO_FATURA", "ESTORNO", "CASHBACK"].includes(row.operationType?.trim().toUpperCase()) ||
    ["reconciled", "own_transfer", "invoice_payment"].includes(row.review.state)) return null;
  const sourceDate = dateOnly(row.date);
  const cents = receiptAmountCents(row.amount);
  return sourceDate && cents ? { sourceDate, amountCents: cents } : null;
}

export function receiptSourceMatches(row: Movement | undefined, receipt: ReceiptOperation) {
  const source = receiptSource(row);
  return Boolean(source && source.sourceDate === receipt.sourceDate && source.amountCents === receipt.amountCents);
}

export function receivedIncomes(ctx: Context) {
  return ctx.client.from("income_sources").select(columns)
    .eq("user_id", ctx.userId).eq("status", "received").is("archived_at", null);
}

export async function listReceiptDateCandidates(ctx: Context, row: Movement) {
  const source = receiptSource(row);
  if (!source) return [];
  const { data, error } = await receivedIncomes(ctx)
    .eq("amount", source.amountCents / 100).order("received_date", { ascending: false, nullsFirst: false })
    .order("id").limit(20);
  if (error) throw new Error("Não foi possível consultar recebimentos existentes.");
  return (data ?? []).flatMap((receipt) => {
    const date = recordedReceiptDate(receipt);
    const personMatch = Boolean(row.suggestedPerson && receipt.person_id === row.suggestedPerson.id);
    return date && date !== source.sourceDate ? [{
      id: receipt.id, name: redactBankText(receipt.name), recordedDate: date, amount: receipt.amount,
      inflowKind: receipt.inflow_kind, linkedReimbursement: Boolean(receipt.linked_reimbursement_id),
      personMatch, confidence: personMatch ? "média" : "baixa",
      reason: personMatch ? "Mesmo valor e nome da contraparte coincide com a pessoa do recebimento. Confira a diferença de data." :
        "Mesmo valor e datas diferentes. Confira a identidade antes de vincular.",
    }] : [];
  }).sort((a, b) => Number(b.personMatch) - Number(a.personMatch));
}

export async function prepareReceiptLink(ctx: Context, row: Movement, id: string | undefined, reason: string | undefined) {
  const source = receiptSource(row);
  const justification = reason?.trim();
  if (!source) throw new Error("A origem deve ser um crédito bancário liquidado, em BRL e sem conciliação anterior.");
  if (!id || !justification || justification.length < 3 || justification.length > 300)
    throw new Error("Informe o recebimento existente e a justificativa da divergência de data.");
  const { data, error } = await receivedIncomes(ctx).eq("id", id).maybeSingle();
  if (error || !data?.updated_at) throw new Error("Recebimento indisponível, arquivado ou ainda não liquidado.");
  const date = recordedReceiptDate(data);
  if (!date || date === source.sourceDate || source.amountCents !== receiptAmountCents(data.amount))
    throw new Error("A confirmação por divergência exige o mesmo valor e duas datas de recebimento distintas.");

  return {
    receipt: { id, version: data.updated_at, recordedDate: date, reason: justification, ...source } satisfies ReceiptOperation,
    name: data.name,
    inflowKind: data.inflow_kind,
    linkedReimbursement: Boolean(data.linked_reimbursement_id),
  };
}
