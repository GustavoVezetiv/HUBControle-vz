import { NextRequest, NextResponse } from "next/server";

import {
  encryptToken,
  exchangeGoogleTasksCode,
  getGoogleTasksOAuthConfig,
  getGoogleTasksReadonlyScope,
  tokenExpiresAt,
} from "@/features/weekly-review/google-tasks-auth";
import {
  flowCookiePath, googleTasksFlowCookie, googleTasksFlowMatches, legacyStateCookieName,
} from "@/features/weekly-review/google-tasks-state";
import { createClient } from "@/lib/supabase/server";
import { getSiteUrl } from "@/lib/supabase/config";

export async function GET(request: NextRequest) {
  const site = new URL(getSiteUrl());
  const searchParams = request.nextUrl.searchParams;
  const error = searchParams.get("error");
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  let completedCookie: { name: string; path: string } | null = null;
  function finish(status: "google" | "google_error", message: string) {
    const url = new URL("/dashboard/weekly-review", site);
    url.searchParams.set(status, message);
    const response = NextResponse.redirect(url, { headers: { "Cache-Control": "no-store" } });
    if (completedCookie) response.cookies.set(completedCookie.name, "", {
      path: completedCookie.path, maxAge: 0, httpOnly: true, secure: site.protocol === "https:", sameSite: "lax",
    });
    return response;
  }
  const restartMessage = "Esta tentativa de conexão expirou ou foi aberta em outro navegador. Clique em Reconectar Google Tasks para iniciar uma nova autorização.";
  if (!state || !/^[a-f0-9]{48}(?:\.\d{10})?$/.test(state)) return finish("google_error", restartMessage);

  const supabase = await createClient();
  if (!supabase) {
    return NextResponse.redirect(new URL("/login", site), { headers: { "Cache-Control": "no-store" } });
  }

  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) {
    return NextResponse.redirect(new URL("/login", site), { headers: { "Cache-Control": "no-store" } });
  }

  const config = getGoogleTasksOAuthConfig();
  if (!config) return finish("google_error", "Configuração do Google Tasks ausente.");
  const cookieName = googleTasksFlowCookie(state);
  if (googleTasksFlowMatches(state, request.cookies.get(cookieName)?.value, auth.user.id, config.encryptionKey)) {
    completedCookie = { name: cookieName, path: flowCookiePath };
  } else if (!state.includes(".") && request.cookies.get(legacyStateCookieName)?.value === state) {
    // Allow an authorization opened before this release to finish within its original cookie lifetime.
    completedCookie = { name: legacyStateCookieName, path: "/" };
  } else {
    return finish("google_error", restartMessage);
  }

  if (error) return finish("google_error", error === "access_denied" ? "A autorização de leitura do Google Tasks foi cancelada." : "O Google não concluiu a autorização. Tente conectar novamente.");
  if (!code) return finish("google_error", "O Google não retornou o código de autorização. Tente conectar novamente.");

  const tokenResult = await exchangeGoogleTasksCode(code);
  if (tokenResult.error || !tokenResult.data) {
    return finish("google_error", tokenResult.error ?? "Não foi possível conectar.");
  }

  const existingResult = await supabase
    .from("routine_google_connections")
    .select("encrypted_refresh_token")
    .eq("user_id", auth.user.id)
    .eq("provider", "google_tasks")
    .maybeSingle();

  if (existingResult.error) {
    console.error("Erro técnico ao buscar conexão Google Tasks existente:", existingResult.error);
    return finish("google_error", "Não foi possível salvar a conexão.");
  }

  const encryptedRefreshToken = tokenResult.data.refresh_token
    ? encryptToken(tokenResult.data.refresh_token)
    : existingResult.data?.encrypted_refresh_token ?? null;

  const upsertResult = await supabase.from("routine_google_connections").upsert(
    {
      user_id: auth.user.id,
      provider: "google_tasks",
      status: encryptedRefreshToken ? "connected" : "error",
      scope: tokenResult.data.scope ?? getGoogleTasksReadonlyScope(),
      encrypted_access_token: encryptToken(tokenResult.data.access_token),
      encrypted_refresh_token: encryptedRefreshToken,
      token_expires_at: tokenExpiresAt(tokenResult.data.expires_in),
      connected_at: new Date().toISOString(),
      last_sync_error: encryptedRefreshToken ? null : "Google não retornou refresh token. Reconecte autorizando acesso offline.",
      raw_json: {
        token_type: tokenResult.data.token_type,
        scope: tokenResult.data.scope,
        has_refresh_token: Boolean(tokenResult.data.refresh_token),
      },
    },
    { onConflict: "user_id,provider" },
  );

  if (upsertResult.error) {
    console.error("Erro técnico ao salvar conexão Google Tasks:", upsertResult.error);
    return finish("google_error", "Não foi possível salvar a conexão.");
  }

  const status = encryptedRefreshToken ? "connected" : "missing_refresh_token";
  return finish("google", status);
}
