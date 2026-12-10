import "server-only";
import type { AppSupabaseClient } from "../shared/types";
import { allReferencePages } from "../shared/paginated-rows";
import { bankEvidence, redactBankText } from "../pluggy/bank-metadata";
import { identifyBank } from "../imports/bank-identity";
import { pluggyConfig } from "../pluggy/config";
import { pluggyDashboard } from "../pluggy/service";
import { calculateReimbursementInterest } from "../reimbursements/interest";
import type { Reimbursement } from "@/lib/supabase/types";
import { cents, type CardIdentity, type ReportData, type ReportRow } from "./analytics";
import { isIndependentAccount, isRealIncome } from "../decision/financial-roles";
import { latestOrganizzeBackup } from "../organizze/backup";
import { organizzeHistory } from "../organizze/history";
type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => v && typeof v === "object" && !Array.isArray(v) ? v as Raw : {};
const text = (v: unknown) => typeof v === "string" ? v : "";
const date = (v: unknown) => /^\d{4}-\d{2}-\d{2}/.test(text(v)) ? text(v).slice(0, 10) : undefined;
const strings = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
export function cardOwner(identities: CardIdentity[], institution: string, lastFour: string) {
  const matches = identities.filter(i => i.active && i.institution === institution && i.lastFour === lastFour);
  return matches.length === 1 ? matches[0] : null;
}
export async function loadReportData(client: AppSupabaseClient, owner: string): Promise<ReportData & {
  ownerId: string; categories: { id: string; name: string }[];
  people: { id: string; name: string }[]; settings: { id: string; updatedAt: string; value: Raw }[];
}> {
  const tables = ["accounts_payable", "income_sources", "credit_card_transactions", "credit_card_invoices",
    "reimbursements", "subscriptions", "installments", "planned_purchases", "credit_cards", "categories", "people",
    "import_rows", "import_batches"] as const;
  const collections = await Promise.all(tables.map(table => allReferencePages((from, to) => client.from(table)
    .select("*", { count: "exact" }).eq("user_id", owner).order("id").range(from, to))));
  const db = Object.fromEntries(tables.map((table, i) => [table, collections[i] as unknown as Raw[]]));
  const active = (table: string) => db[table].filter(r => !r.archived_at);
  const names = (table: string) => new Map(db[table].map(r => [text(r.id), text(r.name)]));
  const categories = names("categories"), people = names("people"), cards = names("credit_cards");
  const invoices = new Map(db.credit_card_invoices.map(r => [text(r.id), r]));
  const settings = db.import_batches.filter(r => obj(r.mapping_config).source === "hub_reports")
    .map(r => ({ id: text(r.id), updatedAt: text(r.updated_at), value: obj(r.mapping_config) }));
  const identities = settings.filter(r => r.value.kind === "card_identity").map(({ id, updatedAt, value: v }) => ({
    id, expectedUpdatedAt: updatedAt, institution: text(v.institution), lastFour: text(v.lastFour), personId: text(v.personId) || null,
    personName: people.get(text(v.personId)) || text(v.personName), modality: text(v.modality),
    ownership: text(v.ownership), active: v.active === true,
  }));
  const annotations = new Map(settings.filter(s => s.value.kind === "annotation").map(s => [text(s.value.key), s.value]));
  const linked = new Map<string, Raw[]>();
  for (const item of db.import_rows) {
    if (!item.target_entity_id || item.target_entity_type === "source_only") continue;
    const key = text(item.target_entity_type) + ":" + text(item.target_entity_id);
    linked.set(key, [...(linked.get(key) ?? []), obj(item.mapped_data)]);
  }
  const warnings: string[] = [];
  let archive: ReturnType<typeof organizzeHistory> | null = null;
  if (process.env.ORGANIZZE_HUB_USER_ID === owner) {
    try {
      const backup = await latestOrganizzeBackup(owner);
      if (backup) archive = organizzeHistory(backup.snapshot);
    } catch { warnings.push("O histórico Organizze não pôde ser conferido nesta leitura."); }
  }
  const historicalByKey = new Map(archive?.movements.flatMap(row => [[row.sourceKey, row], ["organizze:" + row.sourceKey, row]] as const) ?? []);
  let bankData: Awaited<ReturnType<typeof pluggyDashboard>> | null = null;
  if (pluggyConfig().ownerId === owner) {
    try { bankData = await pluggyDashboard(client, owner); } catch { warnings.push("As origens Pluggy estão indisponíveis nesta leitura. A identificação de cartões e a cobertura bancária estão incompletas."); }
  }
  const bankRows = new Map(bankData?.movements.map(row => [row.sourceKey, row]) ?? []);
  const rows: ReportRow[] = [];
  function add(table: string, r: Raw, module: string, overrides: Partial<ReportRow>) {
    const id = text(r.id), key = table + ":" + id;
    const references = linked.get(key) ?? [], annotation = annotations.get(key);
    const source = references.find(r => r.source === "pluggy") ?? references[0] ?? {};
    const external = bankRows.get(text(source.source_key));
    const raw = obj(source.latest_raw), credit = obj(raw.creditCardMetadata);
    const invoice = invoices.get(text(r.invoice_id));
    const cardId = text(r.credit_card_id);
    const card = db.credit_cards.find(c => c.id === cardId);
    // A transaction-specific card number is evidence. The primary card's last digits cannot identify an additional card.
    const maskedFinal = bankEvidence({ creditCardMetadata: credit }).metadata.card?.numberMasked?.slice(-4) ?? "";
    const lastFour = /^\d{4}$/.test(maskedFinal) ? maskedFinal : "";
    const institution = external?.institutionId ?? (text(source.institution) || identifyBank(text(card?.issuer) || text(card?.name)) || "");
    const identity = cardOwner(identities, institution, lastFour);
    const manualPerson = people.get(text(r.person_id)), manualOwnership = text(r.ownership_type) || (source.reviewed === true ? text(source.ownership) : "");
    const amount = cents(r.amount);
    const inheritedTags = references.flatMap(ref => [...strings(ref.tags), ...historicalByKey.get(text(ref.source_key))?.tags ?? []]);
    const historicalTags = external?.historical.flatMap(h => h.tags) ?? [];
    rows.push({
      key, id, module, description: redactBankText(r.description || r.title || r.name) ?? "",
      merchant: external?.merchant?.name || text(r.merchant) || "", amountCents: amount, outstandingCents: 0,
      expense: false, cash: 0, incomeKind: text(r.inflow_kind), stage: "expected",
      origin: text(source.source) || text(r.import_source) || "manual",
      ownership: text(annotation?.ownership) || manualOwnership || "unknown", person: people.get(text(annotation?.personId)) || manualPerson || "",
      suggestedPerson: identity?.personName, suggestedOwnership: identity?.ownership,
      category: categories.get(text(annotation?.categoryId)) || categories.get(text(r.category_id)) || "Sem categoria",
      bank: institution || text(card?.issuer), account: external?.account ?? "",
      card: cards.get(cardId) ?? "", cardLastFour: lastFour,
      tags: [...new Set([...inheritedTags, ...historicalTags, ...strings(annotation?.tags)])],
      type: external?.operationType || text(raw.operationType) || text(r.source_type) || module, status: text(r.status), recurring: r.is_recurring === true,
      dates: { purchase: date(r.transaction_date || r.purchase_date || r.due_date || r.expected_date || r.target_date || r.start_date),
        settlement: date(r.paid_at || r.received_date || r.received_at), competence: date(r.reference_month || r.due_month || invoice?.reference_month),
        due: date(r.due_date || r.expected_date || invoice?.due_date), invoice: date(invoice?.reference_month) },
      href: "/dashboard/" + ({ cards: "cards", invoices: "invoices", income: "income", accounts: "accounts",
        reimbursements: "reimbursements", recurring: "subscriptions", planned: "purchases", installments: "installments" }[module] ?? "imports/pluggy"),
      confidence: annotation || manualPerson || manualOwnership ? "confirmada" : identity ? "sugestão" : "indeterminada",
      evidence: identity ? `Cartão ${identity.lastFour} associado a ${identity.personName}. Confirme a responsabilidade desta compra.` : "",
      ...overrides,
    });
  }
  for (const r of active("credit_card_transactions")) add("credit_card_transactions", r, "cards",
    { expense: true, stage: "realized", status: text(r.reimbursement_status) || "posted" });
  for (const r of active("accounts_payable")) {
    const linkedPurchase = !!r.credit_card_transaction_id || !!r.credit_card_invoice_id || r.paid_with_credit_card === true;
    const financialOperation = !isIndependentAccount(r);
    add("accounts_payable", r, "accounts", { stage: r.status === "cancelled" ? "reference" : r.status === "paid" ? "realized" : "expected",
      expense: !linkedPurchase && !financialOperation && r.status !== "cancelled",
      cash: r.status === "paid" && !linkedPurchase && !financialOperation ? -cents(r.amount) : 0 });
  }
  for (const r of active("income_sources")) {
    const transfer = ["own_transfer", "transfer", "investment_redemption"].includes(text(r.source_type));
    add("income_sources", r, "income", {
      incomeKind: isRealIncome(r) ? "real_income" : r.linked_reimbursement_id ? "reimbursement" : text(r.inflow_kind) === "real_income" ? "third_party_money" : text(r.inflow_kind),
      stage: transfer || r.status === "cancelled" ? "reference" : r.status === "received" ? "realized" : "expected",
      cash: r.status === "received" && !transfer ? cents(r.amount) : 0 });
  }
  for (const r of active("credit_card_invoices")) add("credit_card_invoices", r, "invoices", {
    amountCents: cents(r.total_amount), outstandingCents: Math.max(0, cents(r.total_amount) - cents(r.paid_amount)),
    stage: cents(r.paid_amount) > 0 ? "realized" : "expected", cash: -cents(r.paid_amount),
    dates: { purchase: date(r.due_date), due: date(r.due_date), invoice: date(r.reference_month),
      competence: date(r.reference_month), settlement: date(r.paid_at) } });
  for (const r of active("reimbursements")) add("reimbursements", r, "reimbursements", {
    amountCents: cents(r.expected_amount), outstandingCents: ["received", "cancelled", "renegotiated"].includes(text(r.status)) ? 0 :
      cents(calculateReimbursementInterest(r as unknown as Reimbursement).totalOpen),
    stage: "expected" });
  for (const r of active("subscriptions")) add("subscriptions", r, "recurring", { recurring: true, stage: "reference" });
  for (const r of active("installments")) add("installments", r, "installments", {
    amountCents: cents(r.installment_amount), stage: "reference", dates: { purchase: date(r.due_month), due: date(r.due_month), competence: date(r.due_month) } });
  for (const r of active("planned_purchases")) add("planned_purchases", r, "planned", { amountCents: cents(r.estimated_amount), stage: "planned" });
  for (const row of bankData?.movements ?? []) {
    if (row.review.targetId) continue;
    const rawMeta = row.bankMetadata ?? bankEvidence({}).metadata;
    const identity = cardOwner(identities, row.institutionId, rawMeta.card?.numberMasked?.slice(-4) ?? "");
    rows.push({ key: row.sourceKey, id: row.id, module: "bank", description: row.description, merchant: row.merchant?.name ?? "",
      amountCents: Math.abs(cents(row.amount)), outstandingCents: 0, expense: false, cash: 0, incomeKind: "",
      stage: "reference", origin: "pluggy", ownership: row.review.ownership ?? "unknown",
      person: people.get(row.personId ?? "") ?? "", category: categories.get(row.selectedCategoryId ?? "") ?? "Sem categoria",
      bank: row.institutionId, account: row.account, card: row.accountType === "CREDIT" ? row.account : "",
      cardLastFour: rawMeta.card?.numberMasked?.slice(-4) ?? "", tags: row.historical.flatMap(h => h.tags),
      type: row.operationType || row.kind, status: row.bankStatus, recurring: false, dates: { purchase: row.date },
      href: "/dashboard/imports/pluggy", confidence: identity ? "sugestão" : "indeterminada",
      evidence: identity ? `Cartão associado a ${identity.personName}. Revisão pendente.` : "" });
  }
  for (const row of bankData?.investments ?? []) rows.push({
    key: "investment:" + row.id, id: row.id, module: "investments", description: row.name, merchant: "",
    amountCents: cents(row.balance), outstandingCents: 0, incomeKind: "", expense: false, cash: 0, stage: "reference",
    origin: "pluggy", ownership: "unknown", person: "", category: "", bank: row.institutionId, account: "", card: "",
    cardLastFour: "", tags: [], type: row.type, status: row.status, recurring: false,
    dates: { purchase: date(bankData?.banks.find(b => b.id === row.institutionId)?.fetchedAt) },
    href: "/dashboard/imports/pluggy", confidence: "observada", evidence: "Saldo observado na última coleta. Sem série patrimonial completa.",
  });
  const importedKeys = new Set(db.import_rows.filter(r => r.target_entity_id).map(r => text(obj(r.mapped_data).source_key)));
  for (const row of archive?.movements ?? []) {
    if (importedKeys.has(row.sourceKey) || importedKeys.has("organizze:" + row.sourceKey)) continue;
    rows.push({ key: "organizze:" + row.sourceKey, id: row.sourceId, module: "bank", description: redactBankText(row.description) ?? "",
      merchant: "", amountCents: Math.abs(row.amountCents), outstandingCents: 0, incomeKind: "", expense: false, cash: 0,
      stage: "reference", origin: "organizze", ownership: "unknown", person: "", category: row.categoryPath,
      bank: "", account: row.account, card: row.accountType === "CREDIT" ? row.account : "", cardLastFour: "",
      tags: row.tags, type: row.kind, status: "historical", recurring: false, dates: { purchase: date(row.date) },
      href: "/dashboard/imports/organizze", confidence: "histórica", evidence: "Histórico de origem para referência.",
    });
  }
  for (const row of rows) {
    const identity = cardOwner(identities, row.bank, row.cardLastFour);
    if (identity && row.ownership === "unknown") {
      // Suggested ownership remains excluded from confirmed personal consumption.
      row.evidence ||= `Cartão associado a ${identity.personName}. Responsável ainda não confirmado.`;
    }
  }
  warnings.push("Titularidade sugerida por cartão exige confirmação no lançamento. Consumo pessoal usa apenas titularidade confirmada.",
    "Datas ausentes ficam fora da seleção temporal que depende delas. Saldos de reembolso refletem a leitura atual.",
    "Origens não importadas, assinaturas de cadastro, parcelas já representadas e compras planejadas são referências fora dos totais realizados.",
    "Pagamento parcial de fatura usa o total pago e a data registrada na fatura. Sem datas individuais, a evolução diária de caixa é incompleta.",
    "Saldos de investimentos são observações. Evolução patrimonial exige uma série histórica completa.");
  if (rows.some(r => r.expense && r.ownership === "unknown")) warnings.push("Há despesas com titularidade desconhecida. O consumo pessoal e a taxa de economia têm cobertura parcial.");
  return { rows, identities, warnings, fetchedAt: new Date().toISOString(), ownerId: owner,
    people: [...people].map(([id, name]) => ({ id, name })),
    categories: [...categories].map(([id, name]) => ({ id, name })), settings };
}
