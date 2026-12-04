import "server-only";
import { pluggyConfig } from "./config";
import { configuredPluggyReader, isUuid, PluggyError } from "./client";
import { accumulatedPluggyBackups, latestPluggyBackup, savePluggyBackup } from "./backup";
import { latestOrganizzeBackup } from "../organizze/backup";
import { organizzeHistory } from "../organizze/history";
import { loadOrganizzeReferences } from "../organizze/references";
import { buildPluggyPreview } from "./preview";
import { loadPluggyLedger, stageRows, stagePluggy, unstagedRows } from "./queries";
import { matchRules, suggestRules } from "./reconciliation";
import type { AppSupabaseClient } from "../shared/types";
import type { Institution } from "./types";
import type { Period } from "../organizze/types";
import type { SyncProgress } from "./sync-progress";
import { indexMerchantHistory, publicMerchantMetadata, recognizeMerchant } from "./merchants";
import { bankEvidence, hasBankEvidence, recoverBankEvidence, suggestBankTransfers } from "./bank-metadata";
import type { Raw } from "../organizze/types";

export const pluggyToday = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Cuiaba" }).format(new Date());
export const defaultPluggyPeriod = () => ({
  start: new Date(Date.parse(`${pluggyToday()}T12:00:00Z`) - 45 * 86400000)
    .toISOString()
    .slice(0, 10),
  end: pluggyToday(),
});
export function pluggyMessage(error: unknown) {
  const code = error instanceof PluggyError ? error.code : "local_or_reference_error";
  const messages: Record<string, string> = {
    upstream_401: "Credenciais recusadas pela Pluggy. Confira a aplicação demo.",
    upstream_403:
      "Autorize esta conexão no conector Meu Pluggy da aplicação demo; não crie conexão bancária direta.",
    not_meu_pluggy_proxy:
      "Este item não é um proxy real Meu Pluggy. Copie o itemId da conexão na aplicação demo.",
    upstream_429: "Limite de consultas atingido. Aguarde para consultar novamente.",
    not_configured:
      "Configure as credenciais e o itemId desta instituição em .env.local.",
  };
  return messages[code] ?? `Consulta interrompida (${code}). Backup anterior preservado.`;
}
const active = new Map<string, Promise<{ skipped: boolean }>>();
export async function syncPluggyBank(
  institution: Institution,
  period: Period,
  onlyIfDue = false,
  onProgress?: (progress: SyncProgress) => void,
) {
  const config = pluggyConfig();
  const bank = config.items.find((bank) => bank.id === institution);
  if (!config.credentialsPresent || !bank?.valid)
    throw new PluggyError("not_configured", 503);
  const key = `${config.ownerId}:${bank.itemId}`;
  const running = active.get(key);
  if (running) {
    onProgress?.({ phase: "connection", message: "Aguardando a consulta desta conexão que já está em andamento", percent: 2 });
    await running;
    return { skipped: true };
  }
  const job = (async () => {
    const old = await latestPluggyBackup(config.ownerId, bank.itemId);
    if (
      onlyIfDue &&
      old &&
      Date.now() - Date.parse(old.snapshot.fetchedAt) < 24 * 60 * 60 * 1000
      && old.snapshot.period.start <= period.start && old.snapshot.period.end >= period.end
    )
      return { skipped: true };
    const snapshot = await configuredPluggyReader({
      ...config,
      itemId: bank.itemId,
      institution,
      includeInvestments: true,
    }).sync(period, onProgress);
    onProgress?.({ phase: "saving", message: "Preservando os dados de origem, sem criar lançamentos", percent: 92 });
    await savePluggyBackup(snapshot);
    return { skipped: false };
  })();
  active.set(key, job);
  try {
    return await job;
  } finally {
    active.delete(key);
  }
}

export async function pluggyDashboard(
  client: AppSupabaseClient,
  owner: string,
  stage = false,
) {
  const config = pluggyConfig();
  if (config.ownerId !== owner) throw new Error("Outro proprietário.");
  const [backupByItem, historyBackup, references, initialLedger] = await Promise.all([
    accumulatedPluggyBackups(owner, config.items.filter((bank) => bank.valid).map((bank) => bank.itemId)),
    latestOrganizzeBackup(owner),
    loadOrganizzeReferences(client, owner, { start: "2000-01-01", end: pluggyToday() }),
    loadPluggyLedger(client, owner),
  ]);
  const backups = config.items.map((bank) => bank.valid ? backupByItem.get(bank.itemId) ?? null : null);
  const history = historyBackup ? organizzeHistory(historyBackup.snapshot) : null;
  const initialByKey = new Map(initialLedger.ledger.map((entry) => [entry.sourceKey, entry]));
  const paymentEvidence = new Map<string, ReturnType<typeof bankEvidence>>();
  const views = backups.map((backup, index) => {
    const bank = config.items[index];
    if (!bank.valid) return null;
    const snapshot = backup?.snapshot;
    const transactions = new Map((snapshot?.transactions ?? []).map(raw => [`${raw.accountId}:${raw.id}`, raw]));
    const accounts = new Map((snapshot?.accounts ?? []).map(raw => [String(raw.id), raw]));
    for (const entry of initialLedger.ledger) {
      const origin = entry.origin;
      if (origin?.itemId !== bank.itemId || origin.institution !== bank.id ||
        !["BANK", "CREDIT"].includes(origin.accountType)) continue;
      const valid = (raw: Raw) => isUuid(raw.id) && raw.accountId === origin.accountId &&
        entry.sourceKey === `pluggy:${bank.itemId}:${origin.accountId}:${raw.id}`;
      const latest = valid(entry.latest) ? entry.latest : entry.raw;
      if (!valid(latest)) continue;
      const key = `${latest.accountId}:${latest.id}`;
      const observed = transactions.get(key);
      if (!observed || Date.parse(String(latest.updatedAt)) > Date.parse(String(observed.updatedAt))) transactions.set(key, latest);
      if (!accounts.has(origin.accountId)) accounts.set(origin.accountId, {
        id: origin.accountId, type: origin.accountType,
        name: origin.accountType === "BANK" ? "Conta em histórico" : "Cartão em histórico",
      });
    }
    if (!snapshot && !transactions.size) return null;
    for (const [key, raw] of transactions) {
      const sourceKey = `pluggy:${bank.itemId}:${key}`;
      const entry = initialByKey.get(sourceKey);
      const { raw: effective } = recoverBankEvidence(raw, entry?.latest, backup?.historicalEvidence?.get(key), entry?.raw, entry?.linkedRaw);
      paymentEvidence.set(sourceKey, bankEvidence(effective));
    }
    return buildPluggyPreview({
      version: 1, source: "pluggy", ownerId: owner, institution: bank.id, itemId: bank.itemId,
      fetchedAt: "", item: {}, bills: [], receipts: [], warnings: [], complete: false,
      ...snapshot, accounts: [...accounts.values()], transactions: [...transactions.values()],
      period: { start: "2000-01-01", end: pluggyToday() },
    }, references, history, backup?.historicalEvidence, initialByKey);
  });
  const pendingBatches = backups.map((backup, index) => {
    const preview = views[index];
    return backup && preview && initialLedger.ready
      ? unstagedRows(stageRows(backup.snapshot, preview, initialLedger.rules, references.categories), initialByKey)
      : [];
  });
  const needsStaging = pendingBatches.some((rows) => rows.length > 0);
  if (stage && needsStaging)
    for (const rows of pendingBatches) await stagePluggy(client, rows);
  const data = stage && needsStaging ? await loadPluggyLedger(client, owner) : initialLedger;
  const banks = config.items.map((bank, index) => {
    const view = views[index];
    const rows = view?.movements ?? [];
    const bankRows = rows.filter(row => row.accountType === "BANK");
    const snapshot = backups[index]?.snapshot;
    const state = !config.credentialsPresent
      ? "missing_credentials"
      : !bank.itemId
        ? "missing_proxy"
        : !bank.valid
          ? "invalid_proxy"
          : !snapshot
            ? "not_validated"
            : snapshot.item.status === "UPDATED" &&
                snapshot.item.executionStatus === "SUCCESS"
              ? snapshot.unavailable?.length
                ? "partial"
                : "available"
              : "needs_attention";
    return {
      id: bank.id,
      name: bank.name,
      env: bank.env,
      state,
      configured: config.credentialsPresent && bank.valid,
      fetchedAt: snapshot?.fetchedAt ?? null,
      lastUpdatedAt: snapshot?.item.lastUpdatedAt ?? null,
      collectedPeriod: backups[index]?.latestPeriod ?? snapshot?.period ?? null,
      latestMovement: view?.movements.map((row) => row.date).filter(Boolean).sort().at(-1) ?? null,
      latestCardMovement: view?.movements.filter((row) => row.accountType === "CREDIT").map((row) => row.date).filter(Boolean).sort().at(-1) ?? null,
      bankPending: view?.movements.filter((row) => row.bankStatus === "PENDING").length ?? 0,
      summary: view?.summary ?? null,
      metadataCoverage: {
        transactions: rows.length,
        checking: bankRows.length,
        withPayerName: bankRows.filter(row => row.bankMetadata?.payer?.name).length,
        withReceiverName: bankRows.filter(row => row.bankMetadata?.receiver?.name).length,
        withBothParties: bankRows.filter(row => row.bankMetadata?.paymentCoverage === "both_parties").length,
        withPaymentReference: bankRows.filter(row => row.bankMetadata?.referenceNumber).length,
        withEnrichment: rows.filter(row => row.bankMetadata && hasBankEvidence(row.bankMetadata)).length,
        recoveredFromEarlierRaw: rows.filter(row => row.bankMetadata?.recovered).length,
      },
      warnings: snapshot?.warnings ?? [],
      unavailable: snapshot?.unavailable ?? [],
    };
  });
  const ledgerByKey = new Map(data.ledger.map((entry) => [entry.sourceKey, entry]));
  const proposals = suggestRules(history, references.categories);
  const merchantHistory = indexMerchantHistory(proposals);
  const merchants = data.merchants ?? [];
  const linkedPeople = new Map(references.movements.map((movement) => [`${movement.table}:${movement.id}`, movement.personId ?? null]));
  const transferSuggestions = suggestBankTransfers(views.flatMap(view => (view?.movements ?? []).map(row => ({
    ...row, institutionId: view!.institutionId,
  }))), paymentEvidence);
  const movements = views
    .flatMap((view, index) =>
      (view?.movements ?? []).map((row) => {
        const entry = ledgerByKey.get(row.sourceKey);
        const classification = matchRules(
          row.description,
          row.kind,
          data.rules,
          references.categories,
        );
        const merchant = row.kind === "expense"
          ? recognizeMerchant(row.merchantMetadata, row.kind, merchants, merchantHistory, references.categories, {
            categoryId: classification.categoryId, ambiguous: classification.categoryAmbiguous,
          })
          : null;
        const review = entry?.review ?? {
          state:
            row.candidates.length ||
            row.bankStatus !== "POSTED" ||
            !["expense", "income"].includes(row.kind)
              ? ("pending" as const)
              : ("new" as const),
          categoryId: classification.categoryId,
          ownership: null,
          target: null,
          targetId: null,
          reviewed: false,
        };
        const changedAfterLink =
          review.state === "reconciled" &&
          entry &&
          ((entry.linkedRaw ?? entry.raw).amount !== entry.latest.amount ||
            (entry.linkedRaw ?? entry.raw).date !== entry.latest.date);
        return {
          ...row,
          transferSuggestion: transferSuggestions.get(row.sourceKey),
          bank: config.items[index].name,
          institutionId: config.items[index].id,
          review,
          personId: review.targetId ? (linkedPeople.get(`${review.target}:${review.targetId}`) ?? null) : null,
          groupPersonIds: [...new Set((entry?.review.receiptGroup?.receiptIds ?? []).flatMap((receiptId) => {
            const personId = linkedPeople.get(`income_sources:${receiptId}`);
            return personId ? [personId] : [];
          }))],
          classification,
          merchant,
          selectedCategoryId: review.reviewed
            ? review.categoryId
            : merchant ? (merchant.confidence === "alta" ? merchant.categoryId : null) : classification.categoryId,
          selectedOwnership: review.reviewed ? review.ownership : null,
          changedAfterLink: Boolean(changedAfterLink),
        };
      }),
    )
    .sort((a, b) => b.date.localeCompare(a.date));
  return {
    banks,
    movements,
    accounts: views.flatMap((view) =>
      (view?.accounts ?? []).map((row) => ({
        ...row,
        institutionId: view!.institutionId,
      })),
    ),
    bills: views.flatMap((view) =>
      (view?.bills ?? []).map((row) => ({ ...row, institutionId: view!.institutionId })),
    ),
    investments: views.flatMap((view) =>
      (view?.investments ?? []).map((row) => ({
        ...row,
        institutionId: view!.institutionId,
      })),
    ),
    investmentTransactions: views.flatMap((view) =>
      (view?.investmentTransactions ?? []).map((row) => ({
        ...row,
        institutionId: view!.institutionId,
      })),
    ),
    categories: references.categories,
    people: references.people ?? [],
    rules: data.rules,
    proposals,
    merchants,
    ready: data.ready,
    stagingPending: stage && needsStaging
      ? pendingBatches.some((rows) => unstagedRows(rows, ledgerByKey).length > 0)
      : needsStaging,
    history: history
      ? {
          total: history.total,
          categories: history.categories.length,
          tags: history.tags.length,
          period: history.period,
          fetchedAt: history.fetchedAt,
        }
      : null,
    missingCredentials: ["PLUGGY_CLIENT_ID", "PLUGGY_CLIENT_SECRET"].filter(
      (key) => !process.env[key],
    ),
    financialWrites: 0,
  };
}
export type PluggyDashboard = Awaited<ReturnType<typeof pluggyDashboard>>;

export function publicPluggyDashboard(data: PluggyDashboard) {
  return { ...data,
    movements: data.movements.map(row => ({ ...row, merchantMetadata: publicMerchantMetadata(row.merchantMetadata) })),
    merchants: data.merchants.map(row => ({ ...row, cnpj: null, merchantKey: null })),
  };
}
