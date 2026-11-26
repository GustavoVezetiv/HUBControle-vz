import { identifyBank } from "../imports/bank-identity";
import type { Raw } from "../organizze/types";
import { classifyBillMovement } from "./bill-movement";
import { institutions, type Institution, type PluggySnapshot } from "./types";

type Payment = { id: string; date: string; amountCents: number };
type Card = { id: string; name: string; issuer: string | null; last_four_digits: string | null; due_day: number | null; is_active: boolean };
type Invoice = { id: string; credit_card_id: string; due_date: string; reference_month: string; status: string; total_amount: number; paid_amount: number };

export type PluggyInvoicePreview = {
  sourceKey: string;
  institutionId: Institution;
  institution: string;
  cardName: string;
  dueDate: string;
  closingDate: string | null;
  capturedAt: string;
  sourceStatus: "reported" | "provisional";
  matchedCardId: string | null;
  sourceConflict: boolean;
  totalCents: number | null;
  paidCents: number | null;
  outstandingCents: number | null;
  previousBalanceCents: number | null;
  priorOutstandingCents: number | null;
  financedBalanceCents: number | null;
  purchasesCents: number | null;
  interestCents: number | null;
  iofCents: number | null;
  feeCents: number | null;
  payments: Payment[];
  unassignedPayments: Payment[];
  alerts: string[];
  match: {
    state: "unmatched" | "ambiguous" | "open" | "settled";
    invoiceId: string | null;
    cardName: string | null;
    totalCents: number | null;
    paidCents: number | null;
    outstandingCents: number | null;
    status: string | null;
  };
};

const dayMs = 86_400_000;
const str = (value: unknown) => typeof value === "string" ? value : "";
const object = (value: unknown): Raw => value && typeof value === "object" && !Array.isArray(value) ? value as Raw : {};
const normalized = (value: unknown) => str(value).normalize("NFD").replace(/\p{Diacritic}/gu, "").toUpperCase();
const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
const unique = (values: string[]) => [...new Set(values)];

function date(value: unknown) {
  const prefix = str(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(prefix)) return null;
  const time = new Date(`${prefix}T00:00:00Z`);
  return Number.isFinite(time.valueOf()) && time.toISOString().startsWith(prefix) ? prefix : null;
}

function money(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(Math.round(value * 100))
    ? Math.round(value * 100) : null;
}

function daysBetween(a: string, b: string) {
  return (Date.parse(a) - Date.parse(b)) / dayMs;
}

type Bill = { providerId: string; dueDate: string; capturedAt: string; raw: Raw; payments: Payment[]; unassignedPayments: Payment[]; paymentUncertainty: boolean; sourceConflict: boolean; alerts: string[] };

function attributePayments(bills: Bill[]) {
  const seen = new Map<string, { payment: Payment; reports: Set<number>; conflicting: boolean }>();
  for (const [index, bill] of bills.entries()) {
    for (const raw of rows(bill.raw.payments)) {
      const id = str(raw.id);
      const paymentDate = date(raw.paymentDate);
      const amountCents = money(raw.amount);
      if (!id || !paymentDate || amountCents === null || amountCents <= 0 || raw.currencyCode !== "BRL") {
        bill.alerts.push("Há um pagamento sem identificação, data, valor ou moeda conferível.");
        bill.paymentUncertainty = true;
        continue;
      }
      const payment = { id, date: paymentDate, amountCents };
      const prior = seen.get(id);
      if (prior) {
        prior.reports.add(index);
        if (prior.payment.date !== paymentDate || prior.payment.amountCents !== amountCents) prior.conflicting = true;
      } else seen.set(id, { payment, reports: new Set([index]), conflicting: false });
    }
  }
  const reportsByPaymentValue = new Map<string, { reports: Set<number>; count: number }>();
  for (const { payment, reports } of seen.values()) {
    const key = `${payment.date}:${payment.amountCents}`;
    const combined = reportsByPaymentValue.get(key) ?? { reports: new Set<number>(), count: 0 };
    for (const index of reports) combined.reports.add(index);
    combined.count++;
    reportsByPaymentValue.set(key, combined);
  }
  for (const { payment, reports, conflicting } of seen.values()) {
    // Providers expose payments on either the paid bill or the next statement.
    // The due date disambiguates both shapes. Distance alone cannot infer a
    // destination for an isolated late or advance payment.
    const potential = new Set<number>();
    for (const index of reports) {
      potential.add(index);
      if (index > 0 && daysBetween(bills[index].dueDate, bills[index - 1].dueDate) <= 45) potential.add(index - 1);
    }
    const sameValue = reportsByPaymentValue.get(`${payment.date}:${payment.amountCents}`)!;
    const differentReports = sameValue.count > 1 && sameValue.reports.size > 1;
    const candidates = [...potential].filter((index) => {
      const bill = bills[index];
      const delta = daysBetween(payment.date, bill.dueDate);
      if (Math.abs(delta) > 7) return false;
      const previous = bills[index - 1];
      // A payment dated before a bill closes can still be an early payment, but
      // it cannot be assigned automatically when the preceding bill is closer.
      return !previous || Math.abs(delta) < Math.abs(daysBetween(payment.date, previous.dueDate));
    });
    if (!conflicting && !differentReports && candidates.length === 1) {
      bills[candidates[0]].payments.push(payment);
    } else {
      for (const index of potential) {
        bills[index].alerts.push("Há pagamento sem ciclo inequívoco ou com dados conflitantes; confira no extrato.");
        bills[index].paymentUncertainty = true;
      }
      bills[Math.min(...reports)].unassignedPayments.push(payment);
    }
  }
}

function chargeComponents(bill: Bill, movements: Raw[]) {
  const amounts = { interest: 0, iof: 0, fee: 0 };
  const explicit = { interest: false, iof: false, fee: false };
  let previousBalance: number | null = null;
  let financedBalance: number | null = null;
  const charges = rows(bill.raw.financeCharges);
  const counts = new Map<string, number>();
  for (const raw of charges) counts.set(str(raw.id), (counts.get(str(raw.id)) ?? 0) + 1);
  for (const raw of charges) {
    const kind = normalized(raw.type);
    const info = normalized(raw.additionalInfo);
    const id = str(raw.id);
    const amount = money(raw.amount);
    if (!id || counts.get(id) !== 1 || amount === null || amount < 0 || raw.currencyCode !== "BRL") {
      bill.alerts.push("Há encargo sem identificação única, valor ou moeda conferível.");
      continue;
    }
    if (kind === "IOF") { amounts.iof += amount; explicit.iof = true; }
    else if (kind.includes("INTEREST")) { amounts.interest += amount; explicit.interest = true; }
    else if (kind.includes("FEE") || (kind === "OTHER" && info.trim() === "ENCARGOS DE REFINANCIAMENTO")) { amounts.fee += amount; explicit.fee = true; }
    else if (/\bSALDO (?:EM ATRASO|ANTERIOR|REMANESCENTE)\b/.test(info)) {
      if (previousBalance !== null && previousBalance !== amount) bill.alerts.push("Há mais de um saldo anterior informado; confira a composição na origem.");
      else previousBalance = amount;
    } else if (/\b(?:SALDO FINANCIADO|PARCELAMENTO DE FATURA|SALDO ROTATIVO)\b/.test(info)) {
      if (financedBalance !== null && financedBalance !== amount) bill.alerts.push("Há mais de um saldo financiado informado; confira a composição na origem.");
      else financedBalance = amount;
    } else if (kind === "OTHER") {
      bill.alerts.push("A origem informou outros valores ou agregados. Confira sua natureza antes de somá-los aos encargos.");
    }
  }
  const attached = new Map<string, number>();
  for (const row of movements) {
    const kind = classifyBillMovement(row, "CREDIT");
    const amount = money(row.amount);
    if (row.currencyCode !== "BRL" || row.type !== "DEBIT" || row.status !== "POSTED" || !kind || amount === null || amount <= 0) continue;
    attached.set(kind, (attached.get(kind) ?? 0) + amount);
  }
  for (const kind of ["interest", "iof", "fee"] as const) {
    const observed = attached.get(kind);
    if (explicit[kind] && observed && observed !== amounts[kind]) bill.alerts.push("Encargos da fatura e das movimentações divergem; os valores não foram somados.");
    if (!explicit[kind] && observed) amounts[kind] = observed;
  }
  return {
    interestCents: amounts.interest || (explicit.interest ? 0 : null),
    iofCents: amounts.iof || (explicit.iof ? 0 : null),
    feeCents: amounts.fee || (explicit.fee ? 0 : null),
    previousBalanceCents: previousBalance ?? attached.get("previous_balance") ?? null,
    financedBalanceCents: financedBalance ?? attached.get("financed_balance") ?? null,
  };
}

function matchInvoice(card: Card | null, invoices: Invoice[], dueDate: string): PluggyInvoicePreview["match"] {
  const dueMatches = card ? invoices.filter((invoice) => invoice.credit_card_id === card.id && invoice.due_date === dueDate) : [];
  const monthMatch = card && invoices.some((invoice) => invoice.credit_card_id === card.id && invoice.reference_month.slice(0, 7) === dueDate.slice(0, 7));
  const match = dueMatches.length === 1 ? dueMatches[0] : null;
  const totalCents = money(match?.total_amount);
  const paidCents = money(match?.paid_amount);
  return {
    state: match ? (["paid", "canceled", "cancelled"].includes(match.status) ? "settled" : "open") : dueMatches.length > 1 || monthMatch ? "ambiguous" : "unmatched",
    invoiceId: match?.id ?? null,
    cardName: card?.name ?? null,
    totalCents,
    paidCents,
    outstandingCents: totalCents === null || paidCents === null ? null : Math.max(totalCents - paidCents, 0),
    status: match?.status ?? null,
  };
}

export function buildPluggyInvoicePreview(snapshot: PluggySnapshot, cards: Card[], invoices: Invoice[], today: string): PluggyInvoicePreview[] {
  const creditAccounts = snapshot.accounts.filter((account) => account.type === "CREDIT");
  const candidateCards = cards.filter((card) => card.is_active && (identifyBank(card.issuer) ?? identifyBank(card.name)) === snapshot.institution);
  const institution = institutions.find((bank) => bank.id === snapshot.institution)!.name;
  return creditAccounts.flatMap((account) => {
    const accountId = str(account.id);
    const accountNumber = str(account.number).match(/^\d{4}$|(?<=\D)\d{4}$/)?.[0];
    const byNumber = accountNumber ? candidateCards.filter((card) => card.last_four_digits === accountNumber) : [];
    const card = byNumber.length === 1 ? byNumber[0] : creditAccounts.length === 1 && candidateCards.length === 1 &&
      (!accountNumber || !candidateCards[0].last_four_digits) ? candidateCards[0] : null;
    const cardName = str(account.marketingName) || str(account.name) || "Cartão de crédito";
    const rawBills = snapshot.bills.filter((bill) => bill.accountId === accountId);
    const identity = `pluggy:${snapshot.itemId}:${accountId}`;
    const byDueDate = new Map<string, Bill>();
    for (const { raw, observedAt } of rawBills) {
      const dueDate = date(raw.dueDate);
      const providerId = str(raw.id);
      if (!dueDate || !providerId) continue;
      const already = byDueDate.get(dueDate);
      const capturedAt = observedAt ?? snapshot.fetchedAt;
      if (already && already.providerId !== providerId) {
        already.sourceConflict = true;
        already.alerts.push("A origem apresentou mais de uma fatura para o vencimento; conferir os identificadores antes de conciliar.");
        if (capturedAt > already.capturedAt) Object.assign(already, { providerId, capturedAt, raw });
      } else if (!already || capturedAt >= already.capturedAt) {
        byDueDate.set(dueDate, { providerId, dueDate, raw, capturedAt, payments: [], unassignedPayments: [], paymentUncertainty: false, sourceConflict: already?.sourceConflict ?? false, alerts: already?.alerts ?? [] });
      }
    }
    const bills = [...byDueDate.values()].sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    attributePayments(bills);
    const transactions = new Map(snapshot.transactions.filter((row) => row.accountId === accountId).map((row) => [str(row.id), row]));
    for (const row of snapshot.invoiceContext ?? []) {
      if (row.accountId === accountId) transactions.set(str(row.id), row);
    }
    const movementsByBill = new Map<string, Raw[]>();
    for (const row of transactions.values()) {
      const billId = str(object(row.creditCardMetadata).billId);
      if (!billId) continue;
      const group = movementsByBill.get(billId) ?? [];
      group.push(row);
      movementsByBill.set(billId, group);
    }

    const preview = bills.map((bill): PluggyInvoicePreview => {
      const totalCents = bill.raw.totalAmountCurrencyCode === "BRL" ? money(bill.raw.totalAmount) : null;
      const billPayments = bill.payments.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
      const paidCents = totalCents !== null && billPayments.length ? billPayments.reduce((sum, payment) => sum + payment.amountCents, 0) : null;
      const outstandingCents = totalCents !== null && paidCents !== null && !bill.paymentUncertainty ? Math.max(totalCents - paidCents, 0) : null;
      const match = matchInvoice(card, invoices, bill.dueDate);
      const members = movementsByBill.get(bill.providerId) ?? [];
      const purchases = members.filter((row) => row.currencyCode === "BRL" && row.type === "DEBIT" &&
        row.status === "POSTED" && classifyBillMovement(row, "CREDIT") === "purchase" && (money(row.amount) ?? 0) > 0);
      const purchasesCents = purchases.length ? purchases.reduce((sum, row) => sum + money(row.amount)!, 0) : null;
      const parts = chargeComponents(bill, members);
      if (!billPayments.length) bill.alerts.push("Pagamento deste ciclo ainda não confirmado na origem.");
      if (totalCents === null) bill.alerts.push("Total em BRL indisponível na origem.");
      if (purchasesCents !== null && purchasesCents !== totalCents) bill.alerts.push("As compras identificadas não recompõem o total informado; saldo, encargos, créditos ou cobertura podem explicar a diferença.");
      if (match.state === "ambiguous") bill.alerts.push("Há fatura do mesmo cartão e mês sem correspondência inequívoca de vencimento.");
      if (!card) bill.alerts.push("Cartão do Hub sem correspondência inequívoca.");
      else if (match.state === "unmatched" && card.due_day && card.due_day !== Number(bill.dueDate.slice(-2))) bill.alerts.push("O dia de vencimento informado pelo banco difere do cadastro do cartão no Hub.");
      if (match.invoiceId && ((totalCents !== null && totalCents !== match.totalCents) || (paidCents !== null && paidCents !== match.paidCents))) {
        bill.alerts.push(match.state === "settled" ? "Fatura protegida no Hub com divergência; revisão histórica necessária." : "Fatura do Hub diverge da origem; conferir o ciclo antes de ajustar.");
      }
      return {
        sourceKey: `${identity}:bill:${bill.providerId}`,
        institutionId: snapshot.institution, institution, cardName, dueDate: bill.dueDate,
        closingDate: date(bill.raw.billClosingDate), capturedAt: bill.capturedAt, sourceStatus: "reported",
        matchedCardId: card?.id ?? null, sourceConflict: bill.sourceConflict,
        totalCents, paidCents, outstandingCents, purchasesCents, ...parts, priorOutstandingCents: null,
        payments: billPayments, unassignedPayments: bill.unassignedPayments,
        alerts: unique(bill.alerts), match,
      };
    });

    // Open-cycle dates can arrive before a statement. The Open Finance card
    // balance is used credit limit, which cannot supply the statement total.
    const creditData = object(account.creditData);
    const openDate = date(creditData.balanceDueDate);
    if (openDate && openDate >= today && !byDueDate.has(openDate) &&
        (bills.length === 0 || openDate > bills[bills.length - 1].dueDate) && !snapshot.previousAccountIds?.includes(accountId)) {
      const match = matchInvoice(card, invoices, openDate);
      preview.push({
        sourceKey: `${identity}:provisional:${openDate}`, institutionId: snapshot.institution, institution,
        cardName, dueDate: openDate, closingDate: date(creditData.balanceCloseDate), capturedAt: snapshot.fetchedAt,
        sourceStatus: "provisional", totalCents: null, paidCents: null, outstandingCents: null,
        matchedCardId: card?.id ?? null, sourceConflict: false,
        previousBalanceCents: null, priorOutstandingCents: null, financedBalanceCents: null, purchasesCents: null,
        interestCents: null, iofCents: null, feeCents: null, payments: [], unassignedPayments: [], match,
        alerts: ["Vencimento informado para um ciclo aberto. Total, pagamentos e saldo aguardam o extrato da fatura."],
      });
    }
    for (const [index, cycle] of preview.entries()) {
      const previous = preview[index - 1];
      if (previous && daysBetween(cycle.dueDate, previous.dueDate) >= 20 && daysBetween(cycle.dueDate, previous.dueDate) <= 45) {
        cycle.priorOutstandingCents = previous.outstandingCents;
      }
    }
    return preview;
  });
}
