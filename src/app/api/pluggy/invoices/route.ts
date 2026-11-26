import { accumulatedPluggyBackups } from "@/features/pluggy/backup";
import { pluggyConfig } from "@/features/pluggy/config";
import { buildPluggyInvoicePreview } from "@/features/pluggy/invoice-reconciliation";
import { pluggyToday } from "@/features/pluggy/service";
import { allReferencePages } from "@/features/organizze/references";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}

export async function GET() {
  const client = await createClient();
  if (!client) return json({ error: "Sessão indisponível." }, 401);
  const { data, error } = await client.auth.getUser();
  const config = pluggyConfig();
  if (error || !data.user || (config.ownerId && config.ownerId !== data.user.id)) {
    return json({ error: "Entre como proprietário da integração." }, 401);
  }
  const owner = data.user.id;
  const items = config.items.filter((bank) => bank.valid).map((bank) => bank.itemId);
  if (config.ownerId !== owner || !items.length) return json({ configured: false, invoices: [] });

  try {
    const [backups, cards, invoices] = await Promise.all([
      accumulatedPluggyBackups(owner, items),
      allReferencePages((from, to) => client.from("credit_cards")
        .select("id,name,issuer,last_four_digits,due_day,is_active", { count: "exact" })
        .eq("user_id", owner).order("id").range(from, to)),
      allReferencePages((from, to) => client.from("credit_card_invoices")
        .select("id,credit_card_id,reference_month,due_date,status,total_amount,paid_amount", { count: "exact" })
        .eq("user_id", owner).is("archived_at", null).order("id").range(from, to)),
    ]);
    const today = pluggyToday();
    return json({
      configured: true,
      invoices: [...backups.values()].flatMap(({ snapshot }) => buildPluggyInvoicePreview(snapshot, cards, invoices, today))
        .sort((a, b) => b.dueDate.localeCompare(a.dueDate) || a.institution.localeCompare(b.institution)),
    });
  } catch {
    return json({ error: "Não foi possível conferir as faturas do Meu Pluggy com os registros do Hub." }, 502);
  }
}
