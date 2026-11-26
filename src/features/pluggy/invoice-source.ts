import "server-only";
import { allReferencePages } from "../organizze/references";
import type { AppSupabaseClient } from "../shared/types";
import { accumulatedPluggyBackups } from "./backup";
import { pluggyConfig } from "./config";
import { buildPluggyInvoicePreview } from "./invoice-reconciliation";
import { pluggyToday } from "./service";

export async function loadPluggyInvoiceSource(client: AppSupabaseClient, owner: string) {
  const config = pluggyConfig();
  const items = config.items.filter((bank) => bank.valid).map((bank) => bank.itemId);
  if (config.ownerId !== owner || !items.length) return { configured: false, invoices: [], official: [], cards: [] };
  const [backups, cards, official] = await Promise.all([
    accumulatedPluggyBackups(owner, items),
    allReferencePages((from, to) => client.from("credit_cards")
      .select("id,name,issuer,last_four_digits,due_day,closing_day,is_active,updated_at", { count: "exact" })
      .eq("user_id", owner).order("id").range(from, to)),
    allReferencePages((from, to) => client.from("credit_card_invoices")
      .select("id,credit_card_id,reference_month,closing_date,due_date,status,total_amount,paid_amount,paid_at,archived_at,updated_at", { count: "exact" })
      .eq("user_id", owner).order("id").range(from, to)),
  ]);
  const active = official.filter((invoice) => !invoice.archived_at);
  const today = pluggyToday();
  const invoices = [...backups.values()].flatMap(({ snapshot }) => buildPluggyInvoicePreview(snapshot, cards, active, today))
    .sort((a, b) => b.dueDate.localeCompare(a.dueDate) || a.institution.localeCompare(b.institution));
  return { configured: true, invoices, official, cards };
}

export type PluggyInvoiceSource = Awaited<ReturnType<typeof loadPluggyInvoiceSource>>;
