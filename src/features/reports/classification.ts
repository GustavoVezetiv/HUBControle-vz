import { normalizeDescription } from "../imports/reconciliation";
import type { ReportRow } from "./analytics";
const knownMerchants = [
  { matches: ["jim.com simone scapini", "simone scapini"], name: "Restaurante Panelinha", category: "Alimentação", reason: "Identificação confirmada pelo usuário em Campo Verde." },
  { matches: ["dalcifornari", "dalci fornari"], name: "Estacionamento", category: "Veículos", reason: "Identificação de estacionamento confirmada pelo usuário." },
  { matches: ["wilson tres"], name: "Mecânica", category: "Veículos", reason: "Identificação de mecânica confirmada pelo usuário." },
];
const specific = [
  ["2026-09-28", "marcos antonio de paula", 1200, "Picolés para os alunos", ""],
  ["2026-10-05", "simone scapini", 24654, "Restaurante Panelinha", "Alimentação"],
  ["2026-10-13", "mp banco bradesco", 16708, "Pix no crédito relacionado à mãe", ""],
  ["2026-10-20", "dalci fornari", 800, "Estacionamento", "Veículos"],
  ["2026-10-31", "thalyta pereira", 8000, "Despesa de viagem", ""],
  ["2026-11-05", "simone scapini", 23807, "Restaurante Panelinha", "Alimentação"],
] as const;
export function classificationAdvice(row: ReportRow) {
  const text = normalizeDescription(row.description + " " + row.merchant);
  const exception = specific.find(([day, name, amount]) =>
    row.dates.purchase === day && row.amountCents === amount && text.includes(name));
  if (exception) return { name: exception[3], category: exception[4], confidence: "alta", reason: "Contexto confirmado para esta data, descrição e valor." };
  if (/\bmp\s*\*\s*mp\b/.test(text)) return {
    name: "Pix no crédito · Mercado Pago", category: "", confidence: "média",
    reason: "Confirme destinatário e natureza financeira. Essa operação pode representar transferência, empréstimo ou despesa de terceiro.",
  };
  if (/infpay renan|jim\.com renan/.test(text)) return {
    name: "Possível barbearia", category: "Autocuidado", confidence: "média",
    reason: "A equivalência entre os dois descritores precisa ser confirmada pela evidência deste estabelecimento.",
  };
  const merchant = knownMerchants.find(rule => rule.matches.some(name => text.includes(name)));
  return merchant ? { name: merchant.name, category: merchant.category, confidence: "alta", reason: merchant.reason } : null;
}
export function potentialReportDuplicates(rows: ReportRow[]) {
  const groups = new Map<string, ReportRow[]>();
  for (const row of rows) {
    if ((!row.expense || row.stage !== "realized") && !(row.module === "bank" && row.card)) continue;
    const merchant = normalizeDescription(row.merchant || row.description).replace(/[^a-z0-9 ]/g, " ");
    const brand = merchant.includes("ppro") && merchant.includes("microsoft") ? "ppro" : merchant;
    const key = [row.dates.purchase, row.amountCents, row.bank, row.card, brand].join("|");
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()].filter(rows => rows.length > 1).map(rows => ({
    keys: rows.map(row => row.key), reason: "Mesma data, valor e descritor relacionado. Conferir os registros antes de consolidar.",
  }));
}
