import { pluggyConfig } from "@/features/pluggy/config";
import { loadPluggyInvoiceSource } from "@/features/pluggy/invoice-source";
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
  try {
    const { configured, invoices } = await loadPluggyInvoiceSource(client, owner);
    return json({ configured, invoices });
  } catch {
    return json({ error: "Não foi possível conferir as faturas do Meu Pluggy com os registros do Hub." }, 502);
  }
}
