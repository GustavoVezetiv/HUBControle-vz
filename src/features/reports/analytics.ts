import { getAmountRange, matchesAmountCents, type AmountFilters } from "../shared/amount-filter";
import { normalizeDescription } from "../imports/reconciliation";

export const reportModules = {
  overview: "Visão geral", expenses: "Despesas e compras", income: "Receitas e recebimentos",
  accounts: "Contas", cards: "Cartões e faturas", reimbursements: "Reembolsos",
  third_party: "Despesas de terceiros", recurring: "Recorrentes", installments: "Parcelamentos",
  planned: "Compras planejadas", investments: "Investimentos",
} as const;
export type ReportModule = keyof typeof reportModules;
export type DateBasis = "purchase" | "settlement" | "competence" | "due" | "invoice";
export type ReportRow = {
  key: string; id: string; module: string; description: string; merchant: string;
  amountCents: number; outstandingCents: number; incomeKind: string; expense: boolean; cash: number;
  stage: "realized" | "expected" | "pending" | "planned" | "reference"; origin: string;
  ownership: string; person: string; category: string; bank: string; account: string;
  card: string; cardLastFour: string; tags: string[]; type: string; status: string; recurring: boolean;
  suggestedPerson?: string; suggestedOwnership?: string;
  dates: Partial<Record<DateBasis, string>>; href: string; confidence: string; evidence: string;
};
export type ReportFilters = AmountFilters & {
  start?: string; end?: string; basis?: DateBasis; module?: ReportModule; search?: string;
  categories?: string[]; merchants?: string[]; banks?: string[]; accounts?: string[]; cards?: string[];
  people?: string[]; ownerships?: string[]; tags?: string[]; types?: string[]; statuses?: string[];
  origins?: string[]; stages?: string[]; compareStart?: string; compareEnd?: string; proportional?: boolean;
  granularity?: "day" | "week" | "month" | "year";
};
export type CardIdentity = {
  id?: string; expectedUpdatedAt?: string; institution: string; lastFour: string;
  personId: string | null; personName: string; modality: string; ownership: string; active: boolean;
};
export type ReportData = { rows: ReportRow[]; identities: CardIdentity[]; warnings: string[]; fetchedAt: string };
export const cents = (value: unknown) => typeof value === "number" && Number.isFinite(value) &&
  Number.isSafeInteger(Math.round(value * 100)) ? Math.round(value * 100) : 0;
const dayMs = 86400000;
export function reportToday(now = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Cuiaba" }).format(now);
}
export function reportPeriod(preset: string, now = new Date()) {
  const today = reportToday(now), date = new Date(today + "T12:00:00Z");
  const year = date.getUTCFullYear(), month = date.getUTCMonth();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const back = (n: number) => iso(new Date(date.getTime() - n * dayMs));
  switch (preset) {
    case "today": return { start: today, end: today };
    case "yesterday": return { start: back(1), end: back(1) };
    case "week": return { start: back((date.getUTCDay() + 6) % 7), end: today };
    case "previous_month": return { start: iso(new Date(Date.UTC(year, month - 1, 1))), end: iso(new Date(Date.UTC(year, month, 0))) };
    case "30": case "90": case "180": return { start: back(Number(preset) - 1), end: today };
    case "year": return { start: year + "-01-01", end: year + "-12-31" };
    case "previous_year": return { start: year - 1 + "-01-01", end: year - 1 + "-12-31" };
    case "all": return { start: "", end: "" };
    default: return { start: iso(new Date(Date.UTC(year, month, 1))), end: iso(new Date(Date.UTC(year, month + 1, 0))) };
  }
}
export function validateReportFilters(value: unknown): ReportFilters {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Filtros inválidos.");
  const f = value as ReportFilters;
  for (const key of ["start", "end", "compareStart", "compareEnd"] as const) {
    const date = f[key];
    if (date && (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) throw new Error("Data inválida.");
  }
  if (f.start && f.end && f.start > f.end || f.compareStart && f.compareEnd && f.compareStart > f.compareEnd) throw new Error("Período invertido.");
  if (f.module && !Object.hasOwn(reportModules, f.module)) throw new Error("Módulo inválido.");
  if (f.basis && !["purchase", "settlement", "competence", "due", "invoice"].includes(f.basis)) throw new Error("Perspectiva inválida.");
  if (f.granularity && !["day", "week", "month", "year"].includes(f.granularity)) throw new Error("Agrupamento temporal inválido.");
  for (const key of ["categories", "merchants", "banks", "accounts", "cards", "people", "ownerships", "tags", "types", "statuses", "origins", "stages"] as const) {
    if (f[key] && (!Array.isArray(f[key]) || f[key]!.length > 100 || !f[key]!.every(v => typeof v === "string" && v.length <= 500))) throw new Error("Seleção inválida.");
  }
  if (f.search !== undefined && (typeof f.search !== "string" || f.search.length > 500)) throw new Error("Busca inválida.");
  if (f.proportional !== undefined && typeof f.proportional !== "boolean") throw new Error("Comparação inválida.");
  const range = getAmountRange(f);
  if (range.error) throw new Error(range.error);
  return f;
}
export function selectReportRows(rows: ReportRow[], filters: ReportFilters) {
  const f = validateReportFilters(filters), range = getAmountRange(f), basis = f.basis ?? "purchase";
  const needle = normalizeDescription(f.search ?? "");
  return rows.filter(row => {
    const date = row.dates[basis];
    if ((f.start || f.end) && (!date || f.start && date < f.start || f.end && date > f.end)) return false;
    const selectedModule = f.module ?? "overview";
    if (selectedModule === "expenses" && !row.expense || selectedModule === "income" && row.module !== "income" ||
      selectedModule === "cards" && !["cards", "invoices"].includes(row.module) ||
      selectedModule === "third_party" && (!row.expense || !["third_party", "family"].includes(row.ownership)) ||
      selectedModule === "recurring" && !row.recurring ||
      selectedModule === "reimbursements" && row.module !== "reimbursements" && !(row.module === "income" && row.incomeKind === "reimbursement") ||
      !["overview", "expenses", "income", "cards", "third_party", "recurring", "reimbursements"].includes(selectedModule) && row.module !== selectedModule) return false;
    for (const [key, field] of [["categories", "category"], ["merchants", "merchant"], ["banks", "bank"],
      ["accounts", "account"], ["people", "person"], ["ownerships", "ownership"],
      ["types", "type"], ["statuses", "status"], ["origins", "origin"], ["stages", "stage"]] as const) {
      if (f[key]?.length && !f[key]!.includes(row[field])) return false;
    }
    if (f.cards?.length && !f.cards.some(v => v === row.card || v === row.cardLastFour)) return false;
    if (f.tags?.length && !f.tags.some(tag => row.tags.includes(tag))) return false;
    return matchesAmountCents(row.amountCents, range) && (!needle || normalizeDescription([
      row.description, row.merchant, row.person, row.category, row.bank, row.cardLastFour, ...row.tags,
    ].join(" ")).includes(needle));
  });
}
export function summarizeReport(rows: ReportRow[]) {
  const realized = rows.filter(r => r.stage === "realized");
  const expenses = realized.filter(r => r.expense);
  const total = (list: ReportRow[], get: (r: ReportRow) => number = r => r.amountCents) => list.reduce((sum, r) => sum + get(r), 0);
  const realIncome = total(realized.filter(r => r.module === "income" && r.incomeKind === "real_income"));
  const personal = total(expenses.filter(r => r.ownership === "personal"));
  const thirdParty = total(expenses.filter(r => ["third_party", "family"].includes(r.ownership)));
  const shared = total(expenses.filter(r => r.ownership === "shared"));
  const receipts = total(realized.filter(r => r.module === "income" && r.incomeKind === "reimbursement"));
  const cashIn = total(realized.filter(r => r.cash > 0), r => r.cash);
  const cashOut = -total(realized.filter(r => r.cash < 0), r => r.cash);
  return { realIncome, personal, thirdParty, shared, receipts, cashIn, cashOut, netCash: cashIn - cashOut,
    pendingReimbursements: total(rows.filter(r => r.module === "reimbursements"), r => r.outstandingCents),
    recurring: total(expenses.filter(r => r.recurring)), variable: total(expenses.filter(r => !r.recurring)),
    purchases: expenses.length, average: expenses.length ? Math.round(total(expenses) / expenses.length) : 0,
    unclassified: total(expenses.filter(r => !r.ownership || r.ownership === "unknown")),
    savingsRate: realIncome > 0 ? (realIncome - personal) / realIncome * 100 : null,
    planned: total(rows.filter(r => r.stage === "planned")),
    provisional: rows.filter(r => r.stage === "reference").length,
  };
}
export function groupReport(rows: ReportRow[], field: "category" | "merchant" | "person" | "card" | "bank" | "month",
  basis: DateBasis = "purchase", granularity: ReportFilters["granularity"] = "month") {
  const groups = new Map<string, { name: string; expense: number; income: number; count: number; purchases: number; first: string; last: string }>();
  for (const row of rows) {
    if (row.stage !== "realized" || !row.expense && !(row.module === "income" && row.incomeKind === "real_income")) continue;
    const date = row.dates[basis] ?? "";
    let bucket = date.slice(0, 7);
    if (granularity === "day") bucket = date;
    if (granularity === "year") bucket = date.slice(0, 4);
    if (granularity === "week" && date) {
      const parsed = new Date(date + "T12:00:00Z");
      bucket = new Date(parsed.getTime() - ((parsed.getUTCDay() + 6) % 7) * dayMs).toISOString().slice(0, 10);
    }
    const name = field === "month" ? bucket || "Sem data" : row[field] || "Não informado";
    const group = groups.get(name) ?? { name, expense: 0, income: 0, count: 0, purchases: 0, first: date, last: date };
    if (row.expense) { group.expense += row.amountCents; group.purchases++; }
    else group.income += row.amountCents;
    group.count++;
    group.first = date < group.first ? date : group.first;
    group.last = date > group.last ? date : group.last;
    groups.set(name, group);
  }
  return [...groups.values()].sort((a, b) => field === "month" ? a.name.localeCompare(b.name) : b.expense - a.expense || b.income - a.income);
}
export function buildReport(data: ReportData, filters: ReportFilters) {
  const rows = selectReportRows(data.rows, filters);
  let previous = null;
  if (filters.compareStart && filters.compareEnd) {
    let end = filters.compareEnd;
    if (filters.proportional && filters.start && filters.end) {
      const days = Math.floor((Math.min(Date.parse(filters.end), Date.parse(reportToday())) - Date.parse(filters.start)) / dayMs);
      if (days >= 0) end = new Date(Math.min(Date.parse(end), Date.parse(filters.compareStart) + days * dayMs)).toISOString().slice(0, 10);
    }
    const other = selectReportRows(data.rows, { ...filters, start: filters.compareStart, end });
    const metrics = summarizeReport(other), current = summarizeReport(rows);
    previous = { start: filters.compareStart, end, metrics,
      delta: Object.fromEntries(Object.entries(current).map(([key, value]) => {
        const before = metrics[key as keyof typeof metrics];
        return [key, typeof value === "number" && typeof before === "number" ? {
          absolute: value - before, percent: before !== 0 ? (value - before) / Math.abs(before) * 100 : null,
        } : null];
      })) };
  }
  const grouped = (key: Parameters<typeof groupReport>[1]) => groupReport(rows, key, filters.basis, filters.granularity);
  return { filters, fetchedAt: data.fetchedAt, warnings: data.warnings, count: rows.length,
    metrics: summarizeReport(rows), previous, groups: {
      category: grouped("category"), merchant: grouped("merchant"), person: grouped("person"),
      card: grouped("card"), bank: grouped("bank"), month: grouped("month"),
    }, rows };
}
