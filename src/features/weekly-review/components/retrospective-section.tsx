"use client";

import { useEffect, useState } from "react";
import { SectionCard } from "@/components/ui/section-card";
import { loadRetrospective } from "@/features/weekly-review/retrospective-queries";
import { retrospectivePeriods, type RetrospectiveExample, type RetrospectivePeriod, type RetrospectiveReport } from "@/features/weekly-review/retrospective";
import type { WeeklyReviewData } from "@/features/weekly-review/types";
import { createClient } from "@/lib/supabase/client";

const dateFormat = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Cuiaba" });
const day = (iso: string) => dateFormat.format(new Date(iso));

function TaskLink({ task }: { task: RetrospectiveExample }) {
  return <a className="font-medium underline decoration-mint-500 underline-offset-2" href={task.href}
    target={task.href.startsWith("https:") ? "_blank" : undefined} rel="noreferrer">{task.title}</a>;
}

function EvidenceList<T extends RetrospectiveExample>({ rows, empty, detail }: {
  rows: T[]; empty: string; detail: (task: T) => string;
}) {
  const [limit, setLimit] = useState(6);
  if (!rows.length) return <p className="text-sm">{empty}</p>;
  return <>
    <ul className="divide-y divide-ink-950/10 dark:divide-white/10">{rows.slice(0, limit).map(task =>
      <li key={task.id} className="py-2 text-sm"><TaskLink task={task} />
        <div className="mt-1 text-ink-600 dark:text-slate-300">{detail(task)}</div>
      </li>)}</ul>
    {rows.length > limit && <button type="button" className="mt-3 text-sm font-semibold underline" onClick={() => setLimit(limit + 20)}>
      Mostrar mais ({rows.length - limit})
    </button>}
  </>;
}

function Results({ report }: { report: RetrospectiveReport }) {
  const { range, deliveries, cycles, reopened, projects, stalled, coverage } = report;
  const active = projects[0], ready = stalled.find(task => !task.dependency), waiting = stalled.find(task => task.dependency);
  return <>
    <div className="space-y-1 text-sm text-ink-600 dark:text-slate-300">
      <p className="font-medium">{day(range.from)} a {day(range.until)} · {coverage.completeReads} sincronizações completas no período</p>
      {coverage.since && coverage.latest ? <>
        <p>O Hub acompanha mudanças desde {day(coverage.since)}. Última leitura completa em {day(coverage.latest)}.
          {" "}Conclusões mais antigas usam a data original informada pelo Google Tasks.</p>
        <p>Reaberturas são observadas entre leituras. {coverage.gapDays > 0 && `Maior intervalo sem leitura no período acompanhado: ${coverage.gapDays} dia(s).`}</p>
      </> : <p>Ainda não há sincronização completa registrada para estabelecer a cobertura do histórico.</p>}
    </div>
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
      {[
        ["Tarefas entregues", deliveries.length], ["Projetos ou listas com atividade", projects.length],
        ["Tarefas reabertas", reopened.length], ["Tarefas paradas", coverage.stalledKnown ? stalled.length : "—"],
      ].map(([label, count]) => <div key={label} className="hub-card rounded-lg border border-ink-950/10 p-4">
        <span className="text-sm text-ink-600 dark:text-slate-300">{label}</span><strong className="mt-1 block text-2xl">{count}</strong>
      </div>)}
    </div>
    <div className="grid gap-4 xl:grid-cols-2">
      <SectionCard title="O que entreguei" description={`${cycles} conclusões com data do Google Tasks. Cada tarefa aparece uma vez, mesmo quando concluída novamente.`}>
        <EvidenceList rows={deliveries} empty="Nenhuma conclusão com data confirmada neste período."
          detail={task => [day(task.at), task.group, task.cycles > 1 && `${task.cycles} conclusões`, task.openAgain && "Reaberta na última observação"].filter(Boolean).join(" · ")} />
      </SectionCard>
      <SectionCard title="Em quais projetos avancei" description="As tarefas são agrupadas pela tarefa-pai ou pela lista do Google Tasks. Alterações de notas, prazo, prioridade, lista ou estado também aparecem aqui.">
        <ul className="divide-y divide-ink-950/10 dark:divide-white/10">{projects.map(group =>
          <li key={group.key} className="py-2 text-sm">
            <strong>{group.name}</strong>
            <p>{group.deliveries} entregues · {group.changes} com alterações</p>
            <TaskLink task={group.example} />
          </li>)}</ul>
        {!projects.length && <p className="text-sm">Nenhum grupo com entrega ou mudança registrada no período.</p>}
      </SectionCard>
      <SectionCard title="O que ficou parado" description="Tarefas abertas na última leitura completa cuja última atualização no Google é anterior ao início do período.">
        <EvidenceList rows={stalled} empty={coverage.stalledKnown ? "Nenhuma tarefa atende a esse critério." : "Sem leitura completa no período para verificar quais tarefas continuam abertas."}
          detail={task => [task.group, `Última atualização em ${day(task.at)}`, task.dependency && `Aguardando · ${task.dependency}`].filter(Boolean).join(" · ")} />
      </SectionCard>
      <SectionCard title="O que os dados sugerem">
        <ul className="space-y-3 text-sm">
          {active && <li>{active.name} concentra {active.deliveries} entregas e {active.changes} tarefas com mudanças. Revise o próximo passo a partir de <TaskLink task={active.example} />.</li>}
          {ready && <li><strong>Posso agir agora.</strong> Revise o próximo passo de <TaskLink task={ready} />, sem bloqueio registrado e sem atualização desde {day(ready.at)}.</li>}
          {waiting && <li><strong>Aguardando alguém ou uma data.</strong> Confira a dependência de <TaskLink task={waiting} /> antes de retomar. {waiting.dependency}</li>}
          {!active && !ready && !waiting && <li>A cobertura do período ainda não traz exemplos suficientes para sugerir um próximo passo.</li>}
        </ul>
      </SectionCard>
    </div>
    {reopened.length > 0 && <SectionCard title="Reaberturas observadas" description="A data indica quando o Hub observou a reabertura mais recente no período.">
      <EvidenceList rows={reopened} empty="" detail={task => [day(task.at), task.group].join(" · ")} />
    </SectionCard>}
  </>;
}

export function RetrospectiveSection({ userId, data }: { userId: string | null; data: WeeklyReviewData }) {
  const [period, setPeriod] = useState<RetrospectivePeriod>("7d");
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ period: RetrospectivePeriod; data: WeeklyReviewData; userId: string; retry: number; report: RetrospectiveReport | null } | null>(null);
  useEffect(() => {
    if (!userId) return;
    const controller = new AbortController();
    async function load(owner: string) {
      let report: RetrospectiveReport | null = null;
      try {
        report = await loadRetrospective(createClient(), owner, data, period, controller.signal);
      } catch {
        // A partial history must not be presented as a completed report.
      }
      if (!controller.signal.aborted) setResult({ period, data, userId: owner, retry, report });
    }
    void load(userId);
    return () => controller.abort();
  }, [data, period, retry, userId]);
  const current = result?.data === data && result.period === period && result.retry === retry && result.userId === userId ? result : null;
  return <section className="space-y-4" aria-label="Retrospectiva de tarefas">
    <div role="group" aria-label="Período da retrospectiva" className="flex flex-wrap gap-2">
      {(Object.entries(retrospectivePeriods) as [RetrospectivePeriod, string][]).map(([value, label]) =>
        <button type="button" key={value} aria-pressed={period === value} onClick={() => setPeriod(value)}
          className={`rounded-lg border px-3 py-2 text-sm font-semibold ${period === value ? "border-mint-500 bg-mint-100 text-ink-950" : "hub-card border-ink-950/10"}`}>{label}</button>)}
    </div>
    {current?.report ? <Results key={period} report={current.report} /> : current ? <div role="alert" className="hub-card rounded-lg border p-4 text-sm">
      Não foi possível conferir todo o histórico. <button type="button" className="font-semibold underline" onClick={() => setRetry(retry + 1)}>Tentar novamente</button>
    </div> : <p role="status" className="py-4 text-sm">Lendo as tarefas e o histórico do período…</p>}
  </section>;
}
