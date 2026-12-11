import { normalizeDescription } from "../imports/reconciliation";
import type { HubCategory } from "../organizze/types";
import type { OrganizzeHistory } from "../organizze/history";
import type { ClassificationRule, InboxReview } from "./types";
import type { PluggyPreview } from "./preview";

export function suggestRules(
  history: OrganizzeHistory | null,
  categories: HubCategory[],
) {
  const grouped = new Map<
    string,
    {
      pattern: string;
      category: string;
      categoryId: string | null;
      count: number;
      tags: string[];
      conflicts: boolean;
      kind: string;
      firstDate: string;
      lastDate: string;
    }
  >();
  for (const row of history?.movements ?? []) {
    if (!["expense", "income"].includes(row.kind)) continue;
    const pattern = normalizeDescription(row.description);
    const historicalCategory = row.categoryPath ?? row.category;
    if (pattern.length < 3) continue;
    const matches = categories.filter(
      (category) =>
        normalizeDescription(
          (() => {
            const path: string[] = [],
              seen = new Set<string>();
            let current: HubCategory | undefined = category;
            while (current && !seen.has(current.id)) {
              seen.add(current.id);
              path.unshift(current.name);
              current = categories.find(
                (item) => item.id === current?.parent_category_id,
              );
            }
            return path.join(" / ");
          })(),
        ) === normalizeDescription(historicalCategory) && category.type === row.kind,
    );
    const found = grouped.get(pattern);
    if (found) {
      found.count++;
      found.conflicts ||=
        normalizeDescription(found.category) !==
          normalizeDescription(historicalCategory) || found.kind !== row.kind;
      found.firstDate = [found.firstDate, row.date].filter(Boolean).sort()[0] ?? "";
      found.lastDate = [found.lastDate, row.date].filter(Boolean).sort().at(-1) ?? "";
      found.tags = [...new Set([...found.tags, ...row.tags])];
    } else
      grouped.set(pattern, {
        pattern,
        category: historicalCategory,
        categoryId: matches.length === 1 ? matches[0].id : null,
        count: 1,
        tags: row.tags,
        conflicts: false,
        kind: row.kind,
        firstDate: row.date,
        lastDate: row.date,
      });
  }
  return [...grouped.values()].sort((a, b) => b.count - a.count);
}

export function matchRules(
  description: string,
  kind: string,
  rules: ClassificationRule[],
  categories: HubCategory[],
) {
  const text = normalizeDescription(description);
  const matched = rules.filter(
    (rule) =>
      rule.active &&
      rule.pattern.length >= 3 &&
      text.includes(normalizeDescription(rule.pattern)) &&
      categories.some(
        (category) => category.id === rule.categoryId && category.type === kind,
      ),
  );
  const ids = new Set(matched.map((rule) => rule.categoryId));
  const ownerships = new Set(matched.map((rule) => rule.ownership));
  return {
    categoryId: ids.size === 1 ? matched[0].categoryId : null,
    ownership: matched.length && ownerships.size === 1 ? matched[0].ownership : null,
    ambiguous: ids.size > 1 || ownerships.size > 1,
    categoryAmbiguous: ids.size > 1,
    ruleIds: matched.map((rule) => rule.id),
  };
}

export function validateReview(
  row: PluggyPreview["movements"][number],
  input: InboxReview,
  categoryIds: string[],
) {
  if (
    !input ||
    ![
      "new",
      "pending",
      "historical",
      "reconciled",
      "own_transfer",
      "invoice_payment",
    ].includes(input.state)
  )
    throw new Error("Situação inválida.");
  if (
    input.ownership !== null &&
    !["personal", "third_party", "family", "shared"].includes(input.ownership)
  )
    throw new Error("Titularidade inválida.");
  if (input.categoryId !== null && !categoryIds.includes(input.categoryId))
    throw new Error("Categoria não pertence ao usuário.");
  if (input.state === "reconciled") {
    if (
      row.bankStatus !== "POSTED" ||
      !["expense", "income"].includes(row.kind)
    )
      throw new Error("Pagamento, componente de fatura, estorno ou pendência deve permanecer como referência.");
    const candidate = row.candidates.find(
      (candidate) => candidate.id === input.targetId && candidate.table === input.target,
    );
    if (!candidate) throw new Error("Correspondência inválida; atualize a prévia.");
    if (candidate.invoiceCycleConflict)
      throw new Error("Vencimento da fatura divergente. Confira os dois ciclos antes de vincular.");
  } else if (input.targetId || input.target)
    throw new Error("Vínculo exige conciliação explícita.");
  return {
    state: input.state,
    categoryId: input.categoryId,
    ownership: input.ownership,
    targetId: input.state === "reconciled" ? input.targetId : null,
    target: input.state === "reconciled" ? input.target : null,
  };
}

export function isPluggyOrdinaryCreation(row: PluggyPreview["movements"][number] & {
  review: InboxReview; transferSuggestion?: { possibleOwnTransfer: boolean; ambiguous: boolean };
}) {
  if (row.bankStatus !== "POSTED" || row.currency !== "BRL" || !row.amount || !Number.isFinite(row.amount) ||
    row.candidates.length || row.review.targetId || row.sameHolder || row.transferSuggestion?.possibleOwnTransfer ||
    row.transferSuggestion?.ambiguous || !["new", "pending"].includes(row.review.state)) return false;
  const operation = normalizeDescription(row.operationType ?? "").replace(/[^a-z0-9]+/g, "_");
  const description = normalizeDescription(row.description);
  if (/^(?:own_transfer|internal_transfer|pix_interno|transferencia_entre_contas_proprias|pagamento_fatura|estorno(?:_tecnico)?|cashback|technical_reversal|informational|informativo)$/.test(operation) ||
    /^(?:investment|investimento|aplicacao|resgate)(?:_|$)/.test(operation) ||
    /^(?:pix interno|transferencia (?:interna|entre contas(?: proprias)?)|pagamento (?:da |de )?fatura)\b/.test(description)) return false;
  return row.kind === "income" ? row.accountType === "BANK" && row.direction === "CREDIT"
    : row.kind === "expense" && ["BANK", "CREDIT"].includes(row.accountType ?? "") && row.direction === "DEBIT";
}
