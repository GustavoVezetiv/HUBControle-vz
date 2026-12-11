import { findMovementCandidates } from "../imports/reconciliation";
import type { References, Raw } from "../organizze/types";
import type { OrganizzeHistory } from "../organizze/history";
import type { PluggySnapshot } from "./types";
import { institutions } from "./types";
import { identifyBank, matchConfidence } from "../imports/bank-identity";
import { merchantMetadata } from "./merchants";
import { billAdjustmentLabels, classifyBillMovement } from "./bill-movement";
import { bankEvidence, recoverBankEvidence, redactBankText } from "./bank-metadata";
import { normalizeDescription } from "../imports/reconciliation";
import type { LedgerEntry } from "./types";

const str = (value: unknown) => (typeof value === "string" ? value : "");
const object = (value: unknown): Raw =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Raw) : {};
const cents = (value: unknown) =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  Number.isSafeInteger(Math.round(value * 100))
    ? Math.round(value * 100)
    : null;

export function buildPluggyPreview(
  snapshot: PluggySnapshot,
  refs: References,
  history: OrganizzeHistory | null,
  historicalEvidence?: Map<string, Raw>,
  ledger?: Map<string, LedgerEntry>,
) {
  if (refs.ownerId !== snapshot.ownerId) throw new Error("Referências de outro usuário.");
  const externalDueDates = new Map(snapshot.bills.map(({ accountId, raw }) => [
    `${accountId}:${str(raw.id)}`, str(raw.dueDate).slice(0, 10),
  ]));
  const localDueDates = new Map(refs.invoices.map((invoice) => [invoice.id, invoice.due_date]));
  const names = new Map<string, NonNullable<References["people"]>>();
  for (const person of refs.people ?? []) {
    const key = normalizeDescription(person.name);
    names.set(key, [...(names.get(key) ?? []), person]);
  }
  const accounts = snapshot.accounts.map((raw) => ({
    id: str(raw.id),
    name: str(raw.name),
    type: str(raw.type),
    currency: str(raw.currencyCode),
    balance: typeof raw.balance === "number" ? raw.balance : null,
    dueDate: str(object(raw.creditData).balanceDueDate),
    fromPreviousSync: snapshot.previousAccountIds?.includes(str(raw.id)) ?? false,
    count: snapshot.transactions.filter((row) => row.accountId === raw.id).length,
  }));
  const movements = snapshot.transactions.map((raw) => {
    const sourceKey = `pluggy:${snapshot.itemId}:${raw.accountId}:${raw.id}`;
    const entry = ledger?.get(sourceKey);
    const evidence = recoverBankEvidence(raw, entry?.latest, historicalEvidence?.get(`${raw.accountId}:${raw.id}`), entry?.raw, entry?.linkedRaw);
    const signals = bankEvidence(evidence.raw, evidence.recovered);
    const bankMetadata = signals.metadata;
    const account = accounts.find((account) => account.id === raw.accountId);
    const credit = object(raw.creditCardMetadata);
    const amountCents = cents(raw.amount);
    const date = str(raw.date).slice(0, 10);
    const direction = str(raw.type);
    const otherParty = direction === "CREDIT" ? bankMetadata.payer : direction === "DEBIT" ? bankMetadata.receiver : null;
    const people = otherParty?.name ? names.get(normalizeDescription(otherParty.name)) ?? [] : [];
    const suggestedPerson = account?.type === "BANK" && !signals.sameHolder && people.length === 1 &&
      (otherParty?.name?.trim().split(/\s+/).length ?? 0) > 1
      ? { ...people[0], confidence: "média" as const, reason: "Nome completo da contraparte coincide com um único cadastro do Hub. Confirme a identidade." } : null;
    const operationType = str(raw.operationType);
    const invoiceId = str(credit.billId) || null;
    const invoiceDueDate = invoiceId ? externalDueDates.get(`${raw.accountId}:${invoiceId}`) : null;
    const billComponent = classifyBillMovement(raw, account?.type);
    const inPeriod =
      /^\d{4}-\d{2}-\d{2}$/.test(date) &&
      date >= snapshot.period.start &&
      date <= snapshot.period.end;
    const kind =
      billComponent === "payment"
        ? "invoice_payment"
        : billComponent === "credit"
          ? "card_credit"
          : billComponent && billComponent !== "purchase"
            ? "card_bill_component"
            : direction === "DEBIT"
              ? "expense"
              : direction === "CREDIT"
                ? "income"
                : "unknown";
    const eligible =
      amountCents !== null &&
      inPeriod &&
      raw.currencyCode === "BRL" &&
      raw.status === "POSTED" &&
      (kind === "income" || kind === "expense");
    const candidates = eligible
      ? findMovementCandidates(
          {
            date,
            amountCents,
            kind: kind as "income" | "expense",
            description: str(raw.description),
          },
          refs.movements,
        )
          .flatMap((candidate) => {
            const target = refs.movements.find(
              (row) => row.id === candidate.id && row.table === candidate.table,
            )!;
            if (target.isArchived) return [];
            const card = refs.cards.find((card) => card.id === target.cardId);
            const imported =
              refs.imported?.filter(
                (origin) => origin.target === target.table && origin.id === target.id,
              ) ?? [];
            const historicalBanks = new Set(
              imported.flatMap((origin) => {
                const source = history?.movements.find(
                  (row) => row.sourceKey === origin.sourceKey,
                );
                const bank = identifyBank(source?.account);
                return bank ? [bank] : [];
              }),
            );
            const bank =
              identifyBank(target.institutionId) ??
              identifyBank(card?.issuer) ??
              identifyBank(card?.name) ??
              (historicalBanks.size === 1 ? [...historicalBanks][0] : null);
            const targetDate =
              target.receivedDate === date ? target.receivedDate : target.date;
            const confidence = matchConfidence(
              {
                bank: snapshot.institution,
                date,
                description: str(raw.description),
                accountType: account?.type,
              },
              {
                bank,
                date: targetDate ?? null,
                description: target.description,
                accountType: card ? "CREDIT" : null,
              },
            );
            if (confidence.score === 0) return [];
            const personMatch = Boolean(suggestedPerson && target.personId === suggestedPerson.id);
            const personConflict = Boolean(suggestedPerson && target.personId && target.personId !== suggestedPerson.id);
            const receiptMatch = personMatch && kind === "income" && Boolean(target.linkedReimbursement);
            const score = personMatch ? Math.min(98, confidence.score + 25) : personConflict ? Math.min(65, confidence.score) : confidence.score;
            const reason = confidence.reason + (personMatch ? " Nome da contraparte coincide com a pessoa vinculada." : "") +
              (personConflict ? " A contraparte sugere outra pessoa. Confirme se houve pagamento por terceiro." : "") +
              (receiptMatch ? " O recebimento no Hub está vinculado a reembolso." : "");
            const targetDueDate = target.invoiceId
              ? localDueDates.get(target.invoiceId)
              : null;
            const invoiceCycleConflict = Boolean(
              invoiceDueDate && /^\d{4}-\d{2}-\d{2}$/.test(invoiceDueDate) &&
              targetDueDate && invoiceDueDate !== targetDueDate,
            );
            return [
              {
                ...candidate,
                bank,
                confidence: { ...confidence, score, label: score >= 85 ? "Alta" : score >= 60 ? "Média" : "Baixa", reason },
                personMatch,
                personConflict,
                receiptMatch,
                reason: invoiceCycleConflict
                  ? "Vencimento diferente no Hub. Confira os dois ciclos antes de vincular."
                  : reason,
                description: redactBankText(target.description) ?? "",
                date: target.date,
                receivedDate: target.receivedDate ?? null,
                amount: target.amountCents / 100,
                origin:
                  target.createdOrigin ??
                  (target.sourceType === "organizze" || target.sourceType === "pluggy"
                    ? target.sourceType
                    : "manual"),
                automatic: Boolean(target.isAutomatic),
                ownership: target.ownership ?? null,
                linkedTo: target.linkedTo ?? null,
                invoiceId: target.invoiceId ?? null,
                invoiceCycleConflict,
              },
            ];
          })
          .sort((a, b) => b.confidence.score - a.confidence.score)
      : [];
    const historical = eligible
      ? (history?.movements ?? [])
          .filter(
            (row) =>
              row.kind === kind &&
              Math.abs(row.amountCents) === Math.abs(amountCents!) &&
              Number.isFinite(Date.parse(row.date)) &&
              Math.abs(Date.parse(row.date) - Date.parse(date)) <= 7 * 86400000,
          )
          .map((row) => ({
            sourceKey: row.sourceKey,
            category: row.category,
            categoryPath: row.categoryPath ?? row.category,
            categoryId: row.categoryId,
            tags: row.tags,
            date: row.date,
            account: row.account,
            description: row.description ?? "",
            amount: row.amountCents / 100,
            confidence: matchConfidence(
              {
                bank: snapshot.institution,
                date,
                description: str(raw.description),
                accountType: account?.type,
              },
              {
                bank: row.account,
                date: row.date,
                description: row.description,
                accountType: row.accountType,
              },
            ),
          }))
          .filter((row) => row.confidence.score > 0)
          .sort((a, b) => b.confidence.score - a.confidence.score)
      : [];
    const reliableHistory = historical.filter((row) => row.confidence.score >= 85);
    const paths = new Set(reliableHistory.map((row) => row.categoryPath));
    const historicalPath = paths.size === 1 ? [...paths][0] : null;
    const categoryPath = (id: string) => {
      const path: string[] = [],
        seen = new Set<string>();
      let category = refs.categories.find((row) => row.id === id);
      while (category && !seen.has(category.id)) {
        seen.add(category.id);
        path.unshift(category.name);
        category = refs.categories.find((row) => row.id === category?.parent_category_id);
      }
      return path.join(" / ");
    };
    const normalize = (value: string) =>
      value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim()
        .toLowerCase();
    const matchedCategories = historicalPath
      ? refs.categories.filter(
          (row) =>
            row.type === kind &&
            normalize(categoryPath(row.id)) === normalize(historicalPath),
        )
      : [];
    const historySuggestion = reliableHistory.length
      ? {
          category: historicalPath,
          categoryId: matchedCategories.length === 1 ? matchedCategories[0].id : null,
          tags: [...new Set(reliableHistory.flatMap((row) => row.tags))],
          ambiguous: paths.size > 1,
        }
      : null;
    const alerts: string[] = [];
    if (people.length > 1) alerts.push("O nome da contraparte corresponde a mais de um cadastro. Confirme a pessoa.");
    if (kind === "invoice_payment")
      alerts.push(
        "Pagamento de fatura identificado na origem. Será conferido na fatura.",
      );
    if (billComponent && billComponent in billAdjustmentLabels)
      alerts.push("Componente da fatura reservado à conferência do ciclo.");
    if (["PIX", "TED", "DOC", "TEF"].includes(operationType))
      alerts.push(
        `${operationType} informado pelo banco. Não comprova transferência entre contas próprias; revisar participantes na origem.`,
      );
    if (kind === "card_credit")
      alerts.push(
        "Crédito de cartão: possível pagamento ou estorno; não é nova receita.",
      );
    if (bankMetadata.paymentCoverage !== "absent" || signals.transfer) {
      const missing = [!bankMetadata.payer && "remetente", !bankMetadata.receiver && "destinatário"].filter(Boolean);
      if (missing.length) alerts.push(`O Pluggy não informou dados de ${missing.join(" nem de ")} nas versões disponíveis.`);
      if (bankMetadata.recovered) alerts.push("A prévia recuperou dados adicionais do histórico desta mesma movimentação.");
    }
    if (!inPeriod) alerts.push("Data ausente ou fora do período: somente contexto.");
    if (raw.currencyCode !== "BRL")
      alerts.push("Moeda diferente de BRL: sem comparação automática de valores.");
    if (raw.status !== "POSTED")
      alerts.push("Movimentação não liquidada: somente prévia.");
    if (amountCents === null) alerts.push("Valor inválido: consulte o original.");
    return {
      sourceKey,
      id: str(raw.id),
      providerId: bankMetadata.providerId,
      accountId: str(raw.accountId),
      account: account?.name ?? "Conta desconhecida",
      accountType: account?.type,
      date,
      description: redactBankText(raw.description) ?? "",
      merchantMetadata: merchantMetadata(evidence.raw, snapshot.institution),
      bankMetadata,
      suggestedPerson,
      explicitTransfer: account?.type === "BANK" && signals.transfer,
      sameHolder: account?.type === "BANK" && signals.sameHolder,
      amount: typeof raw.amount === "number" ? raw.amount : null,
      direction,
      operationType,
      requiresPaymentReview: signals.transfer || bankMetadata.paymentCoverage !== "absent",
      currency: str(raw.currencyCode),
      bankStatus: str(raw.status),
      category: str(raw.category) || "Sem categoria",
      categoryId: str(raw.categoryId) || null,
      ownership: null,
      origin: "pluggy" as const,
      kind,
      invoiceId,
      billComponent,
      billForecastDate: /^\d{4}-(0[1-9]|1[0-2])$/.test(str(credit.billForecastDate))
        ? str(credit.billForecastDate)
        : null,
      installment: credit.installmentNumber ?? null,
      installments: credit.totalInstallments ?? null,
      candidates,
      historical,
      historySuggestion,
      status: candidates.length
        ? "possible_match"
        : historical.length
          ? "historical_reference"
          : "pending_classification",
      alerts,
    };
  });
  const dates = movements
    .map((row) => row.date)
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort();
  return {
    source: "pluggy",
    institution:
      institutions.find((bank) => bank.id === snapshot.institution)?.name ??
      snapshot.institution,
    institutionId: snapshot.institution,
    period: snapshot.period,
    fetchedAt: snapshot.fetchedAt,
    item: snapshot.item,
    complete: snapshot.complete,
    warnings: snapshot.warnings,
    coverage: { start: dates[0] ?? null, end: dates.at(-1) ?? null },
    accounts,
    movements,
    bills: snapshot.bills.map(({ accountId, raw }) => ({
      id: str(raw.id),
      accountId,
      dueDate: str(raw.dueDate).slice(0, 10),
      closingDate: str(raw.billClosingDate).slice(0, 10) || null,
      total: typeof raw.totalAmount === "number" ? raw.totalAmount : null,
      currency: str(raw.totalAmountCurrencyCode),
      payments: Array.isArray(raw.payments) ? raw.payments.length : 0,
    })),
    investments: (snapshot.investments ?? []).map((raw) => ({
      id: str(raw.id),
      name: str(raw.name),
      type: str(raw.type),
      currency: str(raw.currencyCode),
      balance: typeof raw.balance === "number" ? raw.balance : null,
      quantity: typeof raw.quantity === "number" ? raw.quantity : null,
      status: str(raw.status),
    })),
    investmentTransactions: (snapshot.investmentTransactions ?? []).map(
      ({ investmentId, raw }) => ({
        id: str(raw.id),
        investmentId,
        date: str(raw.date ?? raw.tradeDate).slice(0, 10),
        type: str(raw.type),
        amount: typeof raw.amount === "number" ? raw.amount : null,
        description: str(raw.description),
      }),
    ),
    unavailable: snapshot.unavailable ?? [],
    summary: {
      accounts: accounts.filter((row) => row.type === "BANK").length,
      cards: accounts.filter((row) => row.type === "CREDIT").length,
      transactions: movements.length,
      bills: snapshot.bills.length,
      investments: snapshot.investments?.length ?? 0,
      investmentTransactions: snapshot.investmentTransactions?.length ?? 0,
      possibleMatches: movements.filter((row) => row.candidates.length).length,
      historicalReferences: movements.filter((row) => row.historical.length).length,
      financialWrites: 0,
    },
    history: history
      ? {
          total: history.total,
          categories: history.categories.length,
          tags: history.tags,
        }
      : null,
  };
}
export type PluggyPreview = ReturnType<typeof buildPluggyPreview>;
