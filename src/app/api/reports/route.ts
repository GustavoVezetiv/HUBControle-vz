import { createClient } from "@/lib/supabase/server";
import { loadReportData } from "@/features/reports/source";
import { saveReportSetting } from "@/features/reports/settings";
export const dynamic = "force-dynamic";
const json = (data: unknown, status = 200) => Response.json(data, {
  status, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
});
async function session() {
  const client = await createClient();
  if (!client) return null;
  const { data, error } = await client.auth.getUser();
  return !error && data.user ? { client, owner: data.user.id } : null;
}
export async function GET() {
  const auth = await session();
  if (!auth) return json({ error: "Entre no Hub para consultar seus relatórios." }, 401);
  try { return json(await loadReportData(auth.client, auth.owner)); }
  catch { return json({ error: "A leitura completa dos relatórios falhou. Atualize para tentar novamente." }, 502); }
}
export async function POST(request: Request) {
  const auth = await session();
  if (!auth) return json({ error: "Sessão necessária." }, 401);
  if (request.headers.get("origin") !== new URL(request.url).origin) return json({ error: "Origem inválida." }, 403);
  try {
    const body = await request.text();
    if (body.length > 18000) return json({ error: "Cadastro excedido." }, 413);
    const input = JSON.parse(body);
    const id = await saveReportSetting(auth.client, input);
    return json({ id });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Não foi possível salvar o cadastro." }, 409);
  }
}
