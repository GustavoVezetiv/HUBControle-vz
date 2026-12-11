import type { AppSupabaseClient } from "../shared/types";
import { isDeepStrictEqual } from "node:util";
import type { Json } from "@/lib/supabase/types";
import { allReferencePages } from "../organizze/references";
import { matchRules } from "./reconciliation";
import type {
  PluggySnapshot,
  ClassificationRule,
  LedgerEntry,
  InboxReview,
} from "./types";
import type { PluggyPreview } from "./preview";
import type { HubCategory } from "../organizze/types";
import type { MerchantAssociation } from "./merchants";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
export async function loadPluggyLedger(client: AppSupabaseClient, owner: string) {
  const [rows, batches, readiness] = await Promise.all([
    allReferencePages((from, to) =>
      client
        .from("import_rows")
        .select("raw_data,mapped_data,target_entity_type,target_entity_id,updated_at", {
          count: "exact",
        })
        .eq("user_id", owner)
        .eq("mapped_data->>source", "pluggy")
        .order("id")
        .range(from, to),
    ),
    allReferencePages((from, to) =>
      client
        .from("import_batches")
        .select("id,mapping_config,updated_at", { count: "exact" })
        .eq("user_id", owner)
        .eq("mapping_config->>source", "pluggy")
        .order("id")
        .range(from, to),
    ),
    client.rpc("pluggy_inbox_ready"),
  ]);
  if (
    readiness.error &&
    readiness.error.code !== "PGRST202" &&
    readiness.error.code !== "42883"
  )
    throw new Error("Não foi possível conferir a disponibilidade da conciliação.");
  const ledger: LedgerEntry[] = rows.map((row) => {
    const metadata = record(row.mapped_data);
    const group = record(metadata.receipt_group);
    const receiptGroup = typeof group.id === "string" && typeof group.totalCents === "number" && typeof group.reason === "string"
      ? { id: group.id, totalCents: group.totalCents, reason: group.reason, sourceKeys: strings(group.sourceKeys), receiptIds: strings(group.receiptIds) }
      : undefined;
    return {
      sourceKey: String(metadata.source_key),
      origin: {
        institution: String(metadata.institution), itemId: String(metadata.item_id),
        accountId: String(metadata.account_id), accountType: String(metadata.account_type),
      },
      raw: record(record(row.raw_data).raw),
      latest: record(metadata.latest_raw),
      linkedRaw: metadata.linked_raw ? record(metadata.linked_raw) : undefined,
      review: {
        state: (metadata.state ?? "pending") as InboxReview["state"],
        categoryId:
          typeof metadata.category_id === "string" ? metadata.category_id : null,
        ownership: (metadata.ownership ?? null) as InboxReview["ownership"],
        target: row.target_entity_id ? row.target_entity_type : null,
        targetId: row.target_entity_id,
        updatedAt: row.updated_at,
        reviewed: metadata.reviewed === true,
        ...(receiptGroup ? { receiptGroup } : {}),
      },
    };
  });
  const rules: ClassificationRule[] = batches.filter(row => record(row.mapping_config).kind === "classification_rule").map((row) => {
    const data = record(row.mapping_config);
    return {
      id: row.id,
      pattern: String(data.pattern ?? ""),
      categoryId: String(data.categoryId ?? ""),
      ownership: (data.ownership ?? null) as ClassificationRule["ownership"],
      active: data.active === true,
    };
  });
  const merchants: MerchantAssociation[] = batches.flatMap(row => {
    const data = record(row.mapping_config);
    if (data.kind !== "merchant_association" || typeof data.name !== "string" || typeof data.categoryId !== "string") return [];
    const optional = (v: unknown) => typeof v === "string" ? v : null;
    return [{ id: row.id, updatedAt: row.updated_at, name: data.name, categoryId: data.categoryId,
      active: data.active === true, original: String(data.original ?? ""), pattern: optional(data.pattern),
      cnpj: optional(data.cnpj), merchantKey: optional(data.merchantKey), mcc: optional(data.mcc),
      source: data.channel === "mcp" ? "mcp" : "web" }];
  });
  return { ledger, rules, merchants, ready: !readiness.error && readiness.data === true };
}

export function stageRows(
  snapshot: PluggySnapshot,
  preview: PluggyPreview,
  rules: ClassificationRule[],
  categories: HubCategory[],
) {
  const rawByKey = new Map(snapshot.transactions.map((raw) => [`${raw.accountId}:${raw.id}`, raw]));
  return preview.movements.flatMap((row) => {
    const raw = rawByKey.get(`${row.accountId}:${row.id}`);
    if (!raw) return [];
    const classification = matchRules(row.description, row.kind, rules, categories);
    return [{
      sourceKey: row.sourceKey,
      institution: snapshot.institution,
      itemId: snapshot.itemId,
      accountId: row.accountId,
      accountType: row.accountType,
      fetchedAt: snapshot.fetchedAt,
      raw,
      categoryId: classification.categoryId,
      ownership: null,
      ruleIds: classification.ruleIds,
      pending:
        row.candidates.length > 0 ||
        row.bankStatus !== "POSTED" ||
        !["expense", "income"].includes(row.kind),
    }];
  });
}

export function unstagedRows(rows: ReturnType<typeof stageRows>, ledger: Map<string, LedgerEntry>) {
  return rows.filter((row) => {
    const entry = ledger.get(row.sourceKey);
    if (entry && Date.parse(String(entry.latest.updatedAt)) > Date.parse(String(row.raw.updatedAt))) return false;
    // Match the existing RPC's update conditions; it remains authoritative and
    // still validates ownership/links under its transaction lock.
    return !entry || !entry.review.updatedAt ||
      entry.origin?.institution !== row.institution || entry.origin.itemId !== row.itemId ||
      entry.origin.accountId !== row.accountId || entry.origin.accountType !== row.accountType ||
      !isDeepStrictEqual(entry.latest, row.raw) ||
      (!entry.review.reviewed && (entry.review.categoryId !== row.categoryId || entry.review.ownership !== row.ownership));
  });
}
export async function stagePluggy(
  client: AppSupabaseClient,
  rows: ReturnType<typeof stageRows>,
) {
  if (!rows.length) return { created: 0, changed: 0 };
  const response = await client.rpc("stage_pluggy_rows", {
    p_rows: rows as unknown as Json,
  });
  if (response.error)
    throw new Error(
      "Falha ao guardar a caixa de entrada. O backup foi preservado; nenhum lançamento financeiro foi criado.",
    );
  return response.data;
}
