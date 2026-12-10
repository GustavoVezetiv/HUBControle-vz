import type { AppSupabaseClient } from "../shared/types";
import type { Json } from "@/lib/supabase/types";
export async function saveReportSetting(client: AppSupabaseClient, change: Record<string, unknown>) {
  if (JSON.stringify(change).length > 16000) throw new Error("Cadastro excede o tamanho permitido.");
  const { data, error } = await client.rpc("save_report_setting", { p_change: change as Json });
  if (error) throw new Error(error.code === "PGRST202" ? "A migration de cadastros analíticos precisa ser aplicada." : "O cadastro mudou ou contém valores inválidos. Recarregue e confira os dados.");
  return data;
}
