import { ElapsedTime } from "@/features/weekly-review/components/elapsed-time";
import { type SyncDisplayProgress, syncProgressPercent } from "@/features/weekly-review/sync-progress";

const stageLabels = {
  discovering: "Buscando as listas do Google Tasks",
  reading: "Lendo as tarefas das listas",
  saving: "Salvando tarefas, histórico e relatório",
  refreshing: "Atualizando a revisão semanal",
  visible: "Sincronização concluída",
};

export function SyncProgressPanel({ progress }: { progress: SyncDisplayProgress }) {
  const { processedLists, totalLists, startedAt, finishedAt, stage } = progress;
  const percent = syncProgressPercent(progress);
  const interrupted = finishedAt !== undefined && stage !== "visible";
  const status = interrupted
    ? stage === "refreshing" ? "Dados salvos · atualização da tela pendente" : "Sincronização interrompida"
    : stageLabels[stage];
  return (
    <section aria-label="Progresso da sincronização" className="space-y-2 rounded-lg border border-ink-200 bg-white p-4 text-sm dark:border-slate-700 dark:bg-slate-900">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <strong role="status">{status}</strong>
        <span className="text-ink-600 dark:text-slate-300">Tempo decorrido <ElapsedTime startedAt={startedAt} finishedAt={finishedAt} /></span>
      </div>
      {percent !== null ? (
        <>
          <div className="flex justify-between gap-2">
            <span>{processedLists}/{totalLists} listas processadas</span>
            <span className="tabular-nums" title="O progresso inclui cada lista lida, o salvamento e a atualização da tela.">{percent}%</span>
          </div>
          <progress className="block h-2 w-full accent-teal-600" aria-label="Sincronização e atualização da tela" value={percent} max={100} />
        </>
      ) : null}
    </section>
  );
}
