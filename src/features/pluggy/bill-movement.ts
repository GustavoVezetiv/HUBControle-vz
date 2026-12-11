import { normalizeDescription } from "../imports/reconciliation";
import type { Raw } from "../organizze/types";

export const billAdjustmentLabels = {
  previous_balance: "Saldo anterior",
  financed_balance: "Saldo financiado",
  interest: "Juros",
  iof: "IOF",
  fee: "Tarifas e outros encargos",
} as const;

type BillAdjustment = keyof typeof billAdjustmentLabels;
export type BillComponent = BillAdjustment | "purchase" | "payment" | "credit";

const normalize = (value: unknown) =>
  typeof value === "string" ? normalizeDescription(value.replace(/[_/.-]+/g, " ")) : "";

export function classifyBillMovement(raw: Raw, accountType?: string): BillComponent | null {
  const operation = normalize(raw.operationType);
  const description = [raw.description, raw.descriptionRaw].map(normalize);
  const additionalInfo = normalize(raw.operationTypeAdditionalInfo);
  const billPayment = /^(?:pagamento|pgto|pagto) (?:(?:parcial|total|antecipado) )?(?:d[aeo] )?(?:fatura|cartao de credito)\b/;
  if (accountType === "CREDIT" && ["estorno", "cashback"].includes(operation)) return "credit";
  if ([operation, additionalInfo, ...description].some((value) => billPayment.test(value))) return "payment";
  if (accountType !== "CREDIT") return null;
  if (raw.type === "CREDIT" && description.includes("pagamento recebido")) return "payment";

  const metadata = raw.creditCardMetadata && typeof raw.creditCardMetadata === "object"
    ? raw.creditCardMetadata as Raw : {};
  const details = [additionalInfo, normalize(metadata.feeTypeAdditionalInfo),
    normalize(metadata.otherCreditsAdditionalInfo), ...description];
  if (details.some((value) => /^(?:estorno|cashback)\b/.test(value))) return "credit";
  if (details.some((value) => /^iof\b/.test(value))) return "iof";
  if (details.some((value) => /^(?:encargos (?:de )?)?juros\b/.test(value))) return "interest";
  if (details.some((value) => /^saldo (?:(?:d[aeo] )?(?:fatura|mes) )?anterior\b/.test(value)))
    return "previous_balance";
  if (
    ["revolving credit", "bill installment", "loan"].includes(normalize(metadata.otherCreditsType)) ||
    operation === "operacoes credito contratadas cartao" ||
    details.some((value) => /^(?:saldo (?:financiado|rotativo)|credito rotativo|financiamento (?:d[aeo] )?fatura|parcelamento (?:d[aeo] )?fatura)\b/.test(value))
  ) return "financed_balance";
  if (operation === "tarifa" || normalize(metadata.feeType) ||
    details.some((value) => /^(?:anuidade$|(?:tarifa|anuidade) (?:d[aeo] )?cartao|encargos (?:d[aeo] )?(?:fatura|rotativo|refinanciamento)|multa (?:d[aeo] )?(?:fatura|atraso))\b/.test(value)))
    return "fee";

  if (raw.type === "CREDIT") return "credit";
  return raw.type === "DEBIT" ? "purchase" : null;
}
