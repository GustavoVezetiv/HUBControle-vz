import { NextRequest, NextResponse } from "next/server";

import { buildGoogleTasksAuthUrl, getGoogleTasksOAuthConfig } from "@/features/weekly-review/google-tasks-auth";
import {
  flowCookiePath, flowLifetimeSeconds, googleTasksFlowCookie, googleTasksFlowProof, newGoogleTasksFlow, oldFlowCookiesToDrop,
} from "@/features/weekly-review/google-tasks-state";
import { createClient } from "@/lib/supabase/server";
import { getSiteUrl } from "@/lib/supabase/config";

export async function GET(request: NextRequest) {
  const site = new URL(getSiteUrl());
  const redirect = (url: URL | string) => NextResponse.redirect(url, { headers: { "Cache-Control": "no-store" } });
  if (request.nextUrl.origin !== site.origin) {
    return redirect(new URL("/api/routine/google-tasks/connect", site));
  }

  const supabase = await createClient();
  if (!supabase) {
    return redirect(new URL("/login", site));
  }

  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) {
    return redirect(new URL("/login", site));
  }

  const state = newGoogleTasksFlow();
  const config = getGoogleTasksOAuthConfig();
  const authUrl = buildGoogleTasksAuthUrl(state, config);

  if (!config || authUrl.error || !authUrl.url) {
    const review = new URL("/dashboard/weekly-review", site);
    review.searchParams.set("google_error", authUrl.error ?? "Configuração OAuth inválida.");
    return redirect(review);
  }

  const response = redirect(authUrl.url);
  const options = { httpOnly: true, sameSite: "lax" as const, secure: site.protocol === "https:", path: flowCookiePath };
  for (const name of oldFlowCookiesToDrop(request.cookies.getAll().map(cookie => cookie.name))) {
    response.cookies.set(name, "", { ...options, maxAge: 0 });
  }
  response.cookies.set(googleTasksFlowCookie(state), googleTasksFlowProof(state, auth.user.id, config.encryptionKey), {
    ...options, maxAge: flowLifetimeSeconds,
  });
  return response;
}
