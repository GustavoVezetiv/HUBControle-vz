import { NextResponse } from "next/server";

import { generateWeeklyAiAnalysis, type AnalysisStage } from "@/features/weekly-review/ai-analysis";
import { createProgressResponse, wantsProgress } from "@/features/weekly-review/progress-stream";
import { createClient } from "@/lib/supabase/server";

type AnalyzeRequest = {
  weekStart?: string;
  weekEnd?: string;
  automatic?: boolean;
};

type StageListener = (stage: AnalysisStage) => void;
type Run = {
  stage: AnalysisStage;
  listeners: Set<StageListener>;
  result: ReturnType<typeof generateWeeklyAiAnalysis>;
};
const running = new Map<string, Run>();

export async function POST(request: Request) {
  const supabase = await createClient();

  if (!supabase) {
    return NextResponse.json({ error: "Supabase não está configurado." }, { status: 500 });
  }

  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) {
    return NextResponse.json({ error: "Sessão não encontrada." }, { status: 401 });
  }

  const body = (await request.json().catch(() => ({}))) as AnalyzeRequest;
  const weekStart = body.weekStart;
  const weekEnd = body.weekEnd;

  if (!isValidDate(weekStart) || !isValidDate(weekEnd) || weekStart > weekEnd) {
    return NextResponse.json({ error: "Período da semana inválido." }, { status: 400 });
  }

  const cacheKey = [auth.user.id, weekStart, weekEnd, body.automatic === true ? "automatic" : "manual"].join(":");
  let run = running.get(cacheKey);
  if (!run) {
    const listeners = new Set<StageListener>();
    const result = generateWeeklyAiAnalysis(supabase, auth.user.id, weekStart, weekEnd, body.automatic === true, stage => {
      const current = running.get(cacheKey);
      if (current) current.stage = stage;
      for (const notify of listeners) notify(stage);
    }).finally(() => running.delete(cacheKey));
    run = { stage: "reading", listeners, result };
    running.set(cacheKey, run);
  }

  const selected = run;
  async function getResult(notify?: StageListener) {
    if (notify) {
      notify(selected.stage);
      selected.listeners.add(notify);
    }
    try {
      const result = await selected.result;
      return { summary: result.data, notice: result.notice, error: result.error?.message, technical: result.error?.technical };
    } finally {
      if (notify) selected.listeners.delete(notify);
    }
  }
  if (wantsProgress(request)) return createProgressResponse<AnalysisStage, Awaited<ReturnType<typeof getResult>>>(getResult);
  const payload = await getResult();
  return NextResponse.json(payload, { status: payload.error && !payload.summary ? 400 : 200 });
}

function isValidDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && value === parsed.toISOString().slice(0, 10);
}
