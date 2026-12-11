import { NextResponse } from "next/server";

import { createProgressResponse, ProgressError, wantsProgress } from "@/features/weekly-review/progress-stream";
import { syncGoogleTasksForUser, type RoutineSyncResult } from "@/features/weekly-review/sync";
import type { SyncListProgress } from "@/features/weekly-review/sync-progress";
import { createClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const supabase = await createClient();

  if (!supabase) {
    return NextResponse.json({ error: "Supabase não está configurado." }, { status: 500 });
  }

  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) {
    return NextResponse.json({ error: "Sessão não encontrada." }, { status: 401 });
  }

  const userId = auth.user.id;
  if (wantsProgress(request)) {
    return createProgressResponse<SyncListProgress, RoutineSyncResult>(async (notify) => {
      const result = await syncGoogleTasksForUser(supabase, userId, { onProgress: notify });
      if (result.error || !result.data) throw new ProgressError(result.error?.message ?? "Não foi possível sincronizar.");
      return result.data;
    });
  }
  const result = await syncGoogleTasksForUser(supabase, userId);

  if (result.error || !result.data) {
    return NextResponse.json({ error: result.error?.message ?? "Não foi possível sincronizar." }, { status: 400 });
  }

  return NextResponse.json(result.data);
}
