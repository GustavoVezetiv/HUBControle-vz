import { bankBrands, type BankId } from "../imports/bank-identity";
import { normalizeDescription } from "../imports/reconciliation";
import type { Raw } from "../organizze/types";

const record = (value: unknown): Raw => value && typeof value === "object" && !Array.isArray(value) ? value as Raw : {};
const str = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
const token = (value: unknown) => str(value)?.match(/^[a-z0-9_-]{1,160}$/i)?.[0] ?? null;
const digits = (value: unknown) => str(value)?.replace(/\D/g, "") ?? "";

const routing: [BankId, string, string][] = [
  ["nubank", "260", "18236120"], ["xp", "348", "33264668"], ["sicredi", "748", "01181521"],
  ["caixa", "104", "00360305"], ["mercado_pago", "323", "10573521"],
  ["itau", "341", "60701190"], ["bradesco", "237", "60746948"],
  ["santander", "033", "90400888"], ["inter", "077", "00416968"], ["bb", "001", "00000000"],
];

export function redactBankText(input: unknown) {
  return str(input)
    ?.replace(/\b\d{2}\.?\d{3}\.?\d{3}[/._-]?\d{4}-?\d{2}\b/g, "•••")
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, "•••")
    .replace(/\b\d{16,}\b/g, "•••")
    .replace(/\b(ag[eê]ncia|branch|conta(?: corrente)?|account|chave pix)(\s*[:#]?\s*)([\d.*-]+|[^\s]*@[^\s]+)/gi, "$1$2•••") ?? null;
}

export function maskBankIdentifier(value: unknown, visible = 4) {
  const text = str(value);
  if (!text) return null;
  const part = digits(text);
  return part.length > visible && visible > 0 ? "••••" + part.slice(-visible) : "••••";
}

function party(value: unknown) {
  const data = record(value);
  const document = record(data.documentNumber);
  const type = str(document.type)?.toUpperCase() ?? null;
  const documentDigits = digits(document.value);
  const fullDocument = documentDigits.length === (type === "CPF" ? 11 : type === "CNPJ" ? 14 : 0) &&
    /^[\d.\/-]+$/.test(str(document.value) ?? "") && !/^(\d)\1+$/.test(documentDigits) ? documentDigits : null;
  const routingNumber = str(data.routingNumber)?.match(/^\d{1,3}$/)?.[0].padStart(3, "0") ?? null;
  const routingNumberISPB = str(data.routingNumberISPB)?.match(/^\d{8}$/)?.[0] ?? null;
  const bank = routing.find(([, compe, ispb]) => routingNumberISPB ? ispb === routingNumberISPB : compe === routingNumber);
  const institution = bank ? bankBrands[bank[0]].name : null;
  const branch = str(data.branchNumber);
  const account = str(data.accountNumber);
  const branchMasked = maskBankIdentifier(branch, 2);
  const accountMasked = maskBankIdentifier(account);
  const documentMasked = maskBankIdentifier(document.value, 2);
  const name = redactBankText(data.name);
  const display = name || routingNumber || routingNumberISPB || branch || account || documentMasked
    ? { name, documentType: type === "CPF" || type === "CNPJ" ? type : null, documentMasked,
      institution, routingNumber, routingNumberISPB, branchMasked, accountMasked }
    : null;
  // These private identifiers are used only inside the server-side matcher.
  const bankKey = bank?.[2] ?? routingNumberISPB ?? routingNumber;
  const accountKey = bankKey && branch && account && digits(account).length >= 4 && /^[0-9. -]+$/.test(account) && /^\d+$/.test(branch)
    ? [bankKey, branch.replace(/^0+(?=\d)/, ""), digits(account)].join(":")
    : null;
  return { display, fullDocument, accountKey };
}

const paymentFields = ["paymentMethod", "referenceNumber", "receiverReferenceId", "reason", "boletoMetadata"] as const;
const partyFields = ["name", "documentNumber", "routingNumber", "routingNumberISPB", "branchNumber", "accountNumber"] as const;
const extraFields = ["descriptionRaw", "operationTypeAdditionalInfo", "providerCode", "providerId", "amountInAccountCurrency", "balance", "order", "createdAt", "updatedAt", "merchant", "creditCardMetadata"] as const;
const useful = (value: unknown): boolean => value != null && (typeof value === "string" ? !!value.trim() : typeof value !== "object" || Object.values(value).some(useful));

/** Recover evidence for the same source key only, preserving the latest financial revision. */
export function recoverBankEvidence(current: Raw, ...older: (Raw | undefined)[]) {
  const merged = { ...current };
  const payment = { ...record(current.paymentData) };
  let recovered = false;
  function fill(target: Raw, source: Raw, keys: readonly string[]) {
    for (const key of keys) if (!useful(target[key]) && useful(source[key])) {
      target[key] = source[key];
      recovered = true;
    }
  }
  for (const old of older) {
    if (!old || old.id !== current.id || old.accountId !== current.accountId ||
      (old.type && current.type && old.type !== current.type) ||
      (old.currencyCode && current.currencyCode && old.currencyCode !== current.currencyCode) ||
      (old.providerId && current.providerId && old.providerId !== current.providerId)) continue;
    fill(merged, old, extraFields.filter(key => key !== "createdAt" && key !== "updatedAt" && key !== "balance" && key !== "amountInAccountCurrency" && key !== "order" && key !== "creditCardMetadata"));
    const previous = record(old.paymentData);
    const reference = token(payment.referenceNumber);
    const previousRef = token(previous.referenceNumber);
    if (reference && previousRef && reference !== previousRef ||
      str(payment.paymentMethod) && str(previous.paymentMethod) && payment.paymentMethod !== previous.paymentMethod) continue;
    for (const role of ["payer", "receiver"] as const) {
      const previousParty = party(previous[role]);
      const nextParty = party(payment[role]);
      const { display: a, accountKey: accountA, fullDocument: docA } = nextParty;
      const { display: b, accountKey: accountB, fullDocument: docB } = previousParty;
      if (docA && docB && docA !== docB || accountA && accountB && accountA !== accountB ||
        a?.routingNumberISPB && b?.routingNumberISPB && a.routingNumberISPB !== b.routingNumberISPB ||
        a?.routingNumber && b?.routingNumber && a.routingNumber !== b.routingNumber ||
        a?.name && b?.name && normalizeDescription(a.name) !== normalizeDescription(b.name)) continue;
      const details = { ...record(payment[role]) };
      fill(details, record(previous[role]), partyFields);
      if (useful(details)) payment[role] = details;
    }
    fill(payment, previous, paymentFields);
  }
  if (useful(payment) || current.paymentData && typeof current.paymentData === "object") merged.paymentData = payment;
  return { raw: merged, recovered };
}

export function bankEvidence(raw: Raw, recovered = false) {
  const payment = record(raw.paymentData);
  const payer = party(payment.payer);
  const receiver = party(payment.receiver);
  const boleto = record(payment.boletoMetadata);
  const credit = record(raw.creditCardMetadata);
  const operationType = token(raw.operationType);
  const paymentMethod = token(payment.paymentMethod);
  const method = paymentMethod ?? operationType;
  const reference = token(payment.referenceNumber);
  const safeRef = (value: unknown) => {
    const id = token(value);
    return id && !/^\d{11}$|^\d{14}$|^\d{16,}$/.test(id) &&
      ![payer, receiver].some(side => side.accountKey?.split(":").at(-1) === digits(id) && /^[0-9-]+$/.test(id))
      ? id : null;
  };
  const metadata = {
    paymentCoverage: payer.display && receiver.display ? "both_parties" as const
      : payer.display || receiver.display ? "one_party" as const
      : useful(payment) ? "payment_only" as const : raw.paymentData == null ? "absent" as const : "empty" as const,
    payer: payer.display, receiver: receiver.display, recovered,
    operationType, paymentMethod, referenceNumber: safeRef(reference), receiverReferenceId: safeRef(payment.receiverReferenceId),
    providerId: safeRef(raw.providerId), providerCode: safeRef(raw.providerCode),
    originalDescription: redactBankText(raw.descriptionRaw), operationDetails: redactBankText(raw.operationTypeAdditionalInfo),
    reason: redactBankText(payment.reason), balanceAfter: number(raw.balance),
    amountInAccountCurrency: number(raw.amountInAccountCurrency), order: number(raw.order),
    sourceCreatedAt: str(raw.createdAt), sourceUpdatedAt: str(raw.updatedAt),
    boleto: useful(boleto) ? { baseAmount: number(boleto.baseAmount), discountAmount: number(boleto.discountAmount),
      interestAmount: number(boleto.interestAmount), hasDigitableLine: Boolean(str(boleto.digitableLine)) } : null,
    card: useful(credit) ? {
      numberMasked: str(credit.cardNumber)?.match(/^\d{4}$/) ? "••••" + str(credit.cardNumber) : maskBankIdentifier(credit.cardNumber),
      purchaseDate: str(credit.purchaseDate), totalPurchaseAmount: number(credit.totalAmount),
      paymentType: token(credit.paymentType), feeType: token(credit.feeType), billPostDate: str(credit.billPostDate),
      transactionDateTime: str(credit.transactionDateTime),
    } : null,
  };
  return {
    metadata,
    transfer: [method, operationType].some(value => /^(PIX|TED|DOC|TEF|TRANSFERENCIA_MESMA_INSTITUICAO)$/i.test(value ?? "")),
    sameHolder: Boolean(payer.fullDocument && payer.fullDocument === receiver.fullDocument),
    payerAccount: payer.accountKey, receiverAccount: receiver.accountKey, reference: safeRef(reference),
  };
}

export type BankMetadata = ReturnType<typeof bankEvidence>["metadata"];
export function hasBankEvidence(m: BankMetadata) {
  return Boolean(m.originalDescription || m.paymentCoverage === "payment_only" || m.payer || m.receiver ||
    m.operationDetails || m.providerCode || m.providerId || m.card || m.balanceAfter !== null ||
    m.amountInAccountCurrency !== null || m.order !== null || m.sourceCreatedAt || m.sourceUpdatedAt);
}
export const bankSearchText = (m?: BankMetadata | null) => m
  ? [m.payer?.name, m.receiver?.name, m.originalDescription, m.operationDetails, m.paymentMethod, m.referenceNumber].filter(Boolean).join(" ")
  : "";

type TransferSource = {
  sourceKey: string; institutionId: string; accountId: string; date: string;
  amount: number | null; direction: string; accountType?: string; currency: string; bankStatus: string;
  explicitTransfer: boolean; sameHolder: boolean;
};
export function suggestBankTransfers(rows: TransferSource[], evidence: Map<string, ReturnType<typeof bankEvidence>>) {
  const groups = new Map<string, TransferSource[]>();
  const keys = new Map<string, string[]>();
  for (const row of rows) {
    const data = evidence.get(row.sourceKey);
    if (!data || row.accountType !== "BANK" || row.bankStatus !== "POSTED" || !row.amount ||
      !["DEBIT", "CREDIT"].includes(row.direction) || !row.explicitTransfer) continue;
    const amount = Math.round(Math.abs(row.amount) * 100);
    const identifiers = [
      data.reference && `operation:${data.reference}`,
      data.payerAccount && data.receiverAccount && `accounts:${data.payerAccount}:${data.receiverAccount}`,
    ].filter((key): key is string => Boolean(key)).map(key => `${row.currency}:${amount}:${key}`);
    keys.set(row.sourceKey, identifiers);
    for (const key of identifiers) {
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }
  }
  const suggestions = new Map(rows.map(row => {
    const found = new Map<string, { sourceKey: string; institutionId: string; date: string; reason: string; rank: number }>();
    for (const key of keys.get(row.sourceKey) ?? []) {
      const byReference = key.includes(":operation:");
      for (const other of groups.get(key) ?? []) {
        if (row.accountId === other.accountId || row.direction === other.direction ||
          !(Math.abs(Date.parse(row.date) - Date.parse(other.date)) <= 3 * 86400000)) continue;
        const data = evidence.get(row.sourceKey), candidate = evidence.get(other.sourceKey);
        if (data?.reference && candidate?.reference && data.reference !== candidate.reference) continue;
        if (found.has(other.sourceKey) && !byReference) continue;
        found.set(other.sourceKey, {
          sourceKey: other.sourceKey, institutionId: other.institutionId, date: other.date,
          reason: byReference ? "Mesmo identificador de pagamento, valor e moeda em direções opostas." :
            "Mesmos remetente e destinatário pela identificação bancária, mesmo valor e direções opostas.",
          rank: byReference ? 2 : 1,
        });
      }
    }
    const best = [...found.values()].sort((a, b) => b.rank - a.rank || a.sourceKey.localeCompare(b.sourceKey));
    const ambiguous = best.length > 1;
    const suggestion = {
      possibleOwnTransfer: row.sameHolder || best.length === 1,
      reason: row.sameHolder ? "O documento informado para os dois participantes coincide." : best.length === 1
        ? "Há uma contraparte compatível em outra conta sincronizada." : null,
      ambiguous,
      matches: best.slice(0, 5).map(({ rank, ...match }) => ({ ...match, confidence: rank === 2 && !ambiguous ? "alta" : "média" })),
    };
    return [row.sourceKey, suggestion] as const;
  }));
  const ambiguousKeys = new Set([...suggestions].filter(([, suggestion]) => suggestion.ambiguous).map(([id]) => id));
  for (const row of rows) {
    const suggestion = suggestions.get(row.sourceKey);
    if (!suggestion || !suggestion.matches.some(match => ambiguousKeys.has(match.sourceKey))) continue;
    suggestion.possibleOwnTransfer = row.sameHolder;
    if (!row.sameHolder) suggestion.reason = null;
    suggestion.ambiguous = true;
    for (const match of suggestion.matches) match.confidence = "média";
  }
  return suggestions;
}
