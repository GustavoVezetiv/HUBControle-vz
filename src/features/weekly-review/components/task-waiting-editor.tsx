"use client";

import { useMemo, useState } from "react";
import { ActionButton, FieldShell, inputClassName } from "@/features/shared/crud-ui";
import { saveTaskWaitingReason } from "@/features/weekly-review/queries";
import { isOpenRecommendationTask } from "@/features/weekly-review/recommendations";
import { createClient } from "@/lib/supabase/client";
import type { RoutineTask } from "@/lib/supabase/types";

export function TaskWaitingEditor({ tasks, userId, onSave }: {
  tasks: RoutineTask[]; userId: string; onSave: (taskId: string, reason: string | null) => void;
}) {
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const options = useMemo(() => tasks.filter(isOpenRecommendationTask), [tasks]);
  const task = options.find(option => option.id === selected);
  const query = search.trim().toLocaleLowerCase("pt-BR");
  const matches = options.filter(option => query ? option.title.toLocaleLowerCase("pt-BR").includes(query) : option.hub_waiting_reason);

  async function save() {
    if (!task || busy) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await saveTaskWaitingReason(createClient(), userId, task, reason);
      if (result.error) throw result.error;
      onSave(task.id, reason.trim() || null);
      setMessage(reason.trim() ? "Espera salva no Hub." : "Espera informada no Hub removida.");
    } catch {
      setMessage("Falha ao salvar a espera. Tente novamente.");
    } finally {
      setBusy(false);
    }
  }

  return <details className="hub-card rounded-lg border border-ink-950/10 p-4 text-sm dark:border-white/10">
    <summary className="cursor-pointer font-semibold">Registrar ou revisar uma espera</summary>
    <div className="mt-4 max-w-xl space-y-3">
      <FieldShell label="Buscar tarefa em aberto">
        <input className={inputClassName} value={search} placeholder="Digite parte do título" disabled={busy}
          onChange={event => { setSearch(event.target.value); setSelected(null); setMessage(""); }} />
      </FieldShell>
      {!task && <ul className="space-y-1">{matches.slice(0, 12).map(option => <li key={option.id}>
        <button type="button" className="text-left underline" onClick={() => {
          setSelected(option.id); setReason(option.hub_waiting_reason ?? ""); setMessage("");
        }}>{option.title}</button>
      </li>)}</ul>}
      {!task && query && !matches.length && <p>Nenhuma tarefa aberta encontrada.</p>}
      {task && <>
        <p className="font-semibold">{task.title}</p>
        <FieldShell label="O que precisa acontecer para você poder agir?">
          <input className={inputClassName} value={reason} maxLength={500} disabled={busy}
            placeholder="Ex.: aguardando a entrega dos alunos" onChange={event => setReason(event.target.value)} />
        </FieldShell>
        <p>O motivo fica no Hub. Apague o texto e salve quando a espera acabar.</p>
        <ActionButton type="button" disabled={busy || (task.hub_waiting_reason ?? "") === reason.trim()} onClick={() => void save()}>
          {busy ? "Salvando…" : "Salvar espera"}
        </ActionButton>
      </>}
      <p role="status">{message}</p>
    </div>
  </details>;
}
