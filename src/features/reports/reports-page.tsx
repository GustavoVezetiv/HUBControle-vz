"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { SectionCard } from "@/components/ui/section-card";
import { ActionButton, inputClassName, Modal } from "@/features/shared/crud-ui";
import { SearchableSelect } from "../shared/searchable-select";
import { buildReport, reportModules, reportPeriod, type ReportData, type ReportFilters, type CardIdentity } from "./analytics";
import { classificationAdvice, potentialReportDuplicates } from "./classification";
import { ReportChart } from "./chart";
import { exportCsv, exportExcel, exportPdf } from "./export";
import { displayReportValue, reportMetricLabels as metricLabels } from "./labels";
type Data = ReportData & { ownerId: string; categories: { id: string; name: string }[]; people: { id: string; name: string }[]; settings: { id: string; updatedAt: string; value: Record<string, unknown> }[] };
const money = (n: number) => (n / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const defaults = (): ReportFilters => ({ ...reportPeriod("month"), basis: "purchase", module: "overview" });
export function ReportsPage() {
  const [data, setData] = useState<Data | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState<ReportFilters>(defaults), [page, setPage] = useState(0);
  const [group, setGroup] = useState<"category" | "merchant" | "person" | "bank" | "card" | "month">("category");
  const [chart, setChart] = useState("bars"), [selected, setSelected] = useState<string[]>([]);
  const [optionSearch, setOptionSearch] = useState<Record<string, string>>({});
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [tags, setTags] = useState(""), [category, setCategory] = useState(""), [person, setPerson] = useState(""), [ownership, setOwnership] = useState("");
  const [identity, setIdentity] = useState<CardIdentity>({ institution: "xp", lastFour: "", personId: null,
    personName: "", modality: "credit_additional", ownership: "family", active: true });
  const [favorites, setFavorites] = useState<{ name: string; filters: ReportFilters }[]>([]), [favoriteName, setFavoriteName] = useState("");
  const load = useCallback(async () => {
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/reports", { cache: "no-store" }), result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setData(result); setSelected([]);
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao consultar relatórios."); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!data?.ownerId) return;
    try { const saved = JSON.parse(localStorage.getItem("hubvz:report-favorites:" + data.ownerId) ?? "[]"); if (Array.isArray(saved)) setFavorites(saved); } catch { /* User can recreate local favorites. */ }
  }, [data?.ownerId]);
  const calculation = useMemo(() => {
    if (!data) return { report: null, error: "" };
    try { return { report: buildReport(data, filters), error: "" }; }
    catch (e) { return { report: null, error: e instanceof Error ? e.message : "Filtros inválidos." }; }
  }, [data, filters]);
  const report = calculation.report;
  const detail = data?.rows.find(row => row.key === detailKey);
  const duplicates = useMemo(() => potentialReportDuplicates(data?.rows ?? []), [data]);
  function patch(change: Partial<ReportFilters>) { setFilters(f => ({ ...f, ...change })); setPage(0); setSelected([]); }
  function drill(name: string) {
    if (group !== "month") {
      patch({ [{ category: "categories", merchant: "merchants", person: "people", bank: "banks", card: "cards" }[group]]: [name] });
      return;
    }
    if (!/^\d{4}(-\d{2})?(-\d{2})?$/.test(name)) return;
    const start = name.length === 4 ? name + "-01-01" : name.length === 7 ? name + "-01" : name;
    const end = name.length === 4 ? name + "-12-31" : name.length === 7 ?
      new Date(Date.UTC(Number(name.slice(0, 4)), Number(name.slice(5, 7)), 0)).toISOString().slice(0, 10) :
      filters.granularity === "week" ? new Date(Date.parse(start) + 6 * 86400000).toISOString().slice(0, 10) : start;
    patch({ start, end });
  }
  async function save(change: unknown) {
    const response = await fetch("/api/reports", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
  }
  async function saveIdentity() {
    setBusy(true); setError("");
    try {
      const { id, expectedUpdatedAt, ...value } = identity;
      await save({ id, expectedUpdatedAt, value: { ...value, kind: "card_identity" } });
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao salvar o cartão."); } finally { setBusy(false); }
  }
  async function annotate() {
    setBusy(true); setError(""); let completed = 0;
    try {
      for (const key of selected) {
        const old = data?.settings.find(s => s.value.kind === "annotation" && s.value.key === key);
        const previousTags = Array.isArray(old?.value.tags) ? old.value.tags : [];
        await save({ id: old?.id, expectedUpdatedAt: old?.updatedAt, value: {
          kind: "annotation", key, tags: [...new Set([...previousTags, ...tags.split(",").map(s => s.trim()).filter(Boolean)])],
          ...(old?.value.categoryId ? { categoryId: old.value.categoryId } : {}),
          ...(old?.value.personId ? { personId: old.value.personId } : {}),
          ...(old?.value.ownership ? { ownership: old.value.ownership } : {}),
          ...(category ? { categoryId: category } : {}), ...(person ? { personId: person } : {}), ...(ownership ? { ownership } : {}),
        } });
        completed++;
      }
      await load();
    } catch (e) {
      await load(); setError(`${completed} anotações salvas. ${e instanceof Error ? e.message : "Falha na próxima anotação."}`);
    } finally { setBusy(false); }
  }
  const choices = (field: keyof NonNullable<Data>["rows"][number]) => [...new Set((data?.rows ?? [])
    .flatMap(row => Array.isArray(row[field]) ? row[field] as string[] : [String(row[field] ?? "")]).filter(Boolean))].sort();
  return <div className="hub-reports space-y-6">
    <PageHeader eyebrow="Financeiro" title="Central de relatórios" description="Consumo, caixa, obrigações e histórico com a mesma base de filtros."
      action={<ActionButton disabled={busy} onClick={() => void load()}>Atualizar dados</ActionButton>} />
    {(error || calculation.error) && <p role="alert" className="rounded border border-red-400 p-3">{error || calculation.error}</p>}
    {busy && <p role="status" className="flex items-center gap-2 text-xs text-ink-600"><LoaderCircle aria-hidden="true" className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />Consultando e conferindo os registros…</p>}
    <nav className="hub-report-tabs flex gap-2" aria-label="Relatórios">{Object.entries(reportModules).map(([key, label]) =>
      <button type="button" key={key} aria-pressed={filters.module === key} className="hub-filter-chip rounded px-3 py-2"
        onClick={() => patch({ module: key as ReportFilters["module"] })}>{label}</button>)}</nav>
    <section className="hub-report-filters" aria-label="Filtros">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <label>Período<select className={inputClassName} defaultValue="month" onChange={e => patch(reportPeriod(e.target.value))}>
          {Object.entries({ today: "Hoje", yesterday: "Ontem", week: "Semana atual", month: "Mês atual", previous_month: "Mês anterior",
            "30": "Últimos 30 dias", "90": "Últimos 90 dias", "180": "Últimos 180 dias", year: "Ano atual", previous_year: "Ano anterior", all: "Todo o histórico" })
            .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <label>Data inicial<input className={inputClassName} type="date" value={filters.start ?? ""} onChange={e => patch({ start: e.target.value })} /></label>
        <label>Data final<input className={inputClassName} type="date" value={filters.end ?? ""} onChange={e => patch({ end: e.target.value })} /></label>
        <label>Perspectiva temporal<select className={inputClassName} value={filters.basis} onChange={e => patch({ basis: e.target.value as ReportFilters["basis"] })}>
          {Object.entries({ purchase: "Data da compra", settlement: "Pagamento ou recebimento", competence: "Competência", due: "Vencimento", invoice: "Referência da fatura" }).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <label>Busca<input className={inputClassName} value={filters.search ?? ""} onChange={e => patch({ search: e.target.value })} placeholder="Estabelecimento, descrição ou pessoa" /></label>
      </div>
      <details className="hub-advanced"><summary>Refinar filtros · valores, pessoas, categorias e comparação</summary>
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <label>Valor exato (R$)<input className={inputClassName} value={filters.amount ?? ""} onChange={e => patch({ amount: e.target.value })} /></label>
        <label>Valor mínimo (R$)<input className={inputClassName} value={filters.minAmount ?? ""} onChange={e => patch({ minAmount: e.target.value })} /></label>
        <label>Valor máximo (R$)<input className={inputClassName} value={filters.maxAmount ?? ""} onChange={e => patch({ maxAmount: e.target.value })} /></label>
      </div>
      <div className="mt-3 flex flex-wrap gap-3">{([
        ["categories", "category", "Categorias"], ["merchants", "merchant", "Estabelecimentos"], ["people", "person", "Pessoas"],
        ["banks", "bank", "Instituições"], ["accounts", "account", "Contas bancárias"], ["cards", "cardLastFour", "Finais de cartão"],
        ["ownerships", "ownership", "Titularidade"], ["tags", "tags", "Tags"], ["types", "type", "Tipo"], ["statuses", "status", "Status"],
        ["origins", "origin", "Origem"], ["stages", "stage", "Realizado ou previsto"],
      ] as const).map(([filter, field, label]) => <details key={filter} className="max-w-xs rounded border p-2">
        <summary>{label} ({filters[filter]?.length ?? 0})</summary>
        <input className={inputClassName} aria-label={"Buscar em " + label} value={optionSearch[filter] ?? ""}
          onChange={e => setOptionSearch(s => ({ ...s, [filter]: e.target.value }))} placeholder={"Buscar em " + label.toLowerCase()} />
        <div className="max-h-52 overflow-auto">{choices(field).filter(value => value.toLocaleLowerCase("pt-BR").includes((optionSearch[filter] ?? "").toLocaleLowerCase("pt-BR"))).map(value => <label className="block text-sm" key={value}>
          <input type="checkbox" checked={filters[filter]?.includes(value) ?? false} onChange={e => patch({
            [filter]: e.target.checked ? [...filters[filter] ?? [], value] : filters[filter]?.filter(v => v !== value),
          })} /> {displayReportValue(value)}
        </label>)}</div>
      </details>)}</div>
      <div className="mt-4 flex flex-wrap gap-2">
        <ActionButton variant="secondary" onClick={() => { setFilters(defaults()); setPage(0); }}>Limpar filtros</ActionButton>
        <input className={inputClassName + " max-w-xs"} aria-label="Nome do filtro favorito" placeholder="Nome da combinação favorita" value={favoriteName} onChange={e => setFavoriteName(e.target.value)} />
        <ActionButton disabled={!favoriteName.trim()} onClick={() => {
          const next = [...favorites.filter(f => f.name !== favoriteName), { name: favoriteName, filters }].slice(-20);
          localStorage.setItem("hubvz:report-favorites:" + data?.ownerId, JSON.stringify(next)); setFavorites(next); setFavoriteName("");
        }}>Salvar favorito neste navegador</ActionButton>
        {favorites.map(f => <button type="button" className="underline" key={f.name} onClick={() => { setFilters(f.filters); setPage(0); }}>{f.name}</button>)}
      </div>
      <details className="mt-4"><summary>Comparar períodos</summary>
        <div className="my-2 flex gap-3"><ActionButton variant="secondary" onClick={() => {
          const p = reportPeriod("previous_month"); patch({ compareStart: p.start, compareEnd: p.end });
        }}>Comparar com mês anterior</ActionButton>
        <ActionButton variant="secondary" onClick={() => {
          const shift = (value: string) => {
            const date = new Date(value + "T12:00:00Z");
            const day = date.getUTCDate(); date.setUTCDate(1); date.setUTCFullYear(date.getUTCFullYear() - 1);
            date.setUTCDate(Math.min(day, new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()));
            return date.toISOString().slice(0, 10);
          };
          if (filters.start && filters.end) patch({ compareStart: shift(filters.start), compareEnd: shift(filters.end) });
        }}>Mesmo período do ano anterior</ActionButton></div><div className="mt-2 grid gap-3 md:grid-cols-3">
        <label>Comparação inicial<input className={inputClassName} type="date" value={filters.compareStart ?? ""} onChange={e => patch({ compareStart: e.target.value })} /></label>
        <label>Comparação final<input className={inputClassName} type="date" value={filters.compareEnd ?? ""} onChange={e => patch({ compareEnd: e.target.value })} /></label>
        <label><input type="checkbox" checked={filters.proportional ?? false} onChange={e => patch({ proportional: e.target.checked })} /> Comparar dias decorridos</label>
      </div></details>
      </details>
    </section>
    {report && <>
      <div className="hub-report-metrics" aria-label="Indicadores principais">{(["realIncome", "personal", "netCash", "pendingReimbursements"] as const).map(key =>
        <ReportMetric key={key} name={key} report={report} />)}</div>
      <details><summary>Ver todos os indicadores · terceiros, caixa e pendências</summary>
        <div className="hub-report-secondary">{Object.keys(metricLabels).filter(key => !["realIncome", "personal", "netCash", "pendingReimbursements"].includes(key)).map(key =>
          <ReportMetric key={key} name={key as keyof typeof metricLabels} report={report} />)}</div>
      </details>
      <SectionCard title="Análise dos lançamentos">
        <div className="mb-4 flex flex-wrap gap-3">
          <label>Agrupar por<select className={inputClassName} value={group} onChange={e => setGroup(e.target.value as typeof group)}>
            {Object.entries({ category: "Categoria", merchant: "Estabelecimento", person: "Pessoa", bank: "Instituição", card: "Cartão", month: "Mês" }).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select></label>
          {group === "month" && <label>Agrupar tempo<select className={inputClassName} value={filters.granularity ?? "month"} onChange={e => patch({ granularity: e.target.value as ReportFilters["granularity"] })}>
            <option value="day">Diário</option><option value="week">Semanal</option><option value="month">Mensal</option><option value="year">Anual</option>
          </select></label>}
          <label>Visualização<select className={inputClassName} value={chart} onChange={e => setChart(e.target.value)}>
            {Object.entries({ bars: "Barras", stacked: "Barras empilhadas", line: "Linhas", area: "Áreas", pie: "Pizza", donut: "Rosca", table: "Tabela" }).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select></label>
          <div className="hub-report-actions"><ActionButton variant="secondary" onClick={() => exportCsv(report)}>CSV</ActionButton>
          <ActionButton variant="secondary" onClick={() => void exportExcel(report).catch(() => setError("Falha ao exportar Excel."))}>Excel</ActionButton>
          <ActionButton variant="secondary" onClick={() => void exportPdf(report, document.querySelector<HTMLCanvasElement>("canvas[data-report-chart]")).catch(() => setError("Falha ao exportar PDF."))}>PDF</ActionButton></div>
        </div>
        {chart !== "table" && <ReportChart rows={report.groups[group]} mode={chart} onSelect={drill} />}
        <details className="mt-4"><summary>Ver tabela do agrupamento</summary><div className="mt-3 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th>{displayReportValue(group)}</th><th>Despesa</th><th>Receita real</th><th>Compras</th><th>Ticket médio</th><th>Primeira / última</th></tr></thead>
          <tbody>{report.groups[group].map(row => <tr key={row.name} className="border-t"><td className="py-2">{row.name}</td><td>{money(row.expense)}</td><td>{money(row.income)}</td><td>{row.purchases}</td><td>{money(row.purchases ? Math.round(row.expense / row.purchases) : 0)}</td><td>{row.first} / {row.last}</td></tr>)}</tbody></table></div></details>
      </SectionCard>
      <SectionCard title="Lançamentos" description={report.count + " registros filtrados · referências bancárias fora dos totais realizados"}>
        <div className="mb-3 flex flex-wrap gap-2">
          <label><input type="checkbox" checked={selected.length > 0 && report.rows.slice(page * 50, page * 50 + 50).every(r => selected.includes(r.key))}
            onChange={e => setSelected(e.target.checked ? report.rows.slice(page * 50, page * 50 + 50).filter(r => !r.key.startsWith("pluggy:") && !r.key.startsWith("organizze:") && r.module !== "investments").map(r => r.key) : [])} /> Selecionar página</label>
        </div>
        <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th>Selecionar</th><th>Data</th><th>Lançamento</th><th>Valor</th><th>Pessoa / titularidade</th><th>Categoria / origem</th></tr></thead>
          <tbody>{report.rows.slice(page * 50, page * 50 + 50).map(row => {
            const advice = classificationAdvice(row);
            return <tr key={row.key} className="border-t align-top">
              <td><input aria-label={"Selecionar " + row.description} type="checkbox" disabled={row.key.startsWith("pluggy:") || row.key.startsWith("organizze:") || row.module === "investments"} checked={selected.includes(row.key)}
                onChange={e => setSelected(e.target.checked ? [...selected, row.key] : selected.filter(k => k !== row.key))} /></td>
              <td className="py-3 pr-3">{row.dates[filters.basis ?? "purchase"] ?? "Sem data"}</td>
              <td className="max-w-sm py-3 pr-3"><button type="button" className="text-left font-semibold underline" onClick={() => setDetailKey(row.key)}>{row.merchant || row.description}</button>{row.merchant && row.merchant !== row.description && <p>{row.description}</p>}
                <p className="text-xs">{displayReportValue(row.stage)} · {row.cardLastFour ? "Final " + row.cardLastFour : row.bank}</p>
                {advice && <p className="mt-1 text-xs">Sugestão {advice.confidence} · {advice.name} {advice.category} · {advice.reason}</p>}
                {row.evidence && <p className="mt-1 text-xs">{row.evidence}</p>}
                {row.tags.length > 0 && <p className="text-xs">{row.tags.join(" · ")}</p>}
              </td><td>{money(row.amountCents)}</td><td>{row.person || row.suggestedPerson || "A identificar"}<p>{displayReportValue(row.ownership)}</p>{row.suggestedPerson && !row.person && <small>Sugestão pelo cartão</small>}</td><td>{row.category}<p>{displayReportValue(row.origin)}</p></td>
            </tr>;
          })}</tbody></table></div>
        {report.count === 0 && <EmptyState title="Nenhum lançamento nesta seleção" description="Ajuste o período ou combine outros filtros para explorar seus dados." />}
        <div className="mt-4 flex gap-3"><ActionButton disabled={page === 0} onClick={() => setPage(page - 1)}>Anterior</ActionButton><span>Página {page + 1} de {Math.max(1, Math.ceil(report.count / 50))}</span><ActionButton disabled={(page + 1) * 50 >= report.count} onClick={() => setPage(page + 1)}>Próxima</ActionButton></div>
        {selected.length > 0 && <div className="mt-5 space-y-3 rounded border p-4">
          <p>Confirmar anotação analítica em {selected.length} registros selecionados</p>
          <label>Tags adicionais, separadas por vírgula<input className={inputClassName} value={tags} onChange={e => setTags(e.target.value)} /></label>
          <SearchableSelect label="Categoria confirmada para o relatório" value={category} onChange={setCategory}
            options={data?.categories.map(c => ({ value: c.id, label: c.name })) ?? []} />
          <SearchableSelect label="Pessoa confirmada" value={person} onChange={setPerson} options={data?.people.map(p => ({ value: p.id, label: p.name })) ?? []} />
          <label>Titularidade<select className={inputClassName} value={ownership} onChange={e => setOwnership(e.target.value)}>
            <option value="">Manter</option>{["personal", "family", "third_party", "shared"].map(o => <option key={o} value={o}>{displayReportValue(o)}</option>)}
          </select></label>
          <ActionButton disabled={busy} onClick={() => void annotate()}>Confirmar anotações selecionadas</ActionButton>
        </div>}
      </SectionCard>
      <SectionCard title="Cobertura e qualidade">
        <p>Leitura em {new Date(report.fetchedAt).toLocaleString("pt-BR")} · {report.metrics.provisional} referências na seleção</p>
        <ul className="mt-2 list-disc space-y-1 pl-5">{report.warnings.map(w => <li key={w}>{w}</li>)}</ul>
        {duplicates.length > 0 && <details className="mt-3"><summary>{duplicates.length} grupos com possível duplicidade</summary>{duplicates.map((d, i) => <p className="my-2 text-sm" key={i}>{d.reason} {d.keys.map(k => data?.rows.find(r => r.key === k)?.description).join(" / ")}</p>)}</details>}
      </SectionCard>
    </>}
    <details className="hub-advanced"><summary>Gerenciar identificação de cartões físicos, digitais e adicionais</summary><div className="mt-4"><SectionCard title="Cartões físicos, digitais e adicionais">
      <p className="mb-3 text-sm">A associação indica o titular provável. A responsabilidade confirmada no lançamento prevalece.</p>
      <details className="mb-4"><summary>Mapeamento XP informado</summary><div className="mt-2 flex flex-wrap gap-2">
        {[
          ["1338", "Gustavo", "credit_digital", "personal"], ["1439", "Gustavo", "credit_physical", "personal"],
          ["3110", "Gustavo", "debit_digital", "personal"], ["2348", "Jackeline", "credit_additional", "family"],
          ["6750", "Edinaldo", "credit_additional", "family"],
        ].map(([lastFour, name, modality, ownership]) => <button className="rounded border p-2" key={lastFour} onClick={() => {
          const existing = data?.identities.find(i => i.institution === "xp" && i.lastFour === lastFour);
          if (existing) { setIdentity(existing); return; }
          const matches = data?.people.filter(p => p.name.toLowerCase().split(/\s+/).includes(name.toLowerCase())) ?? [];
          setIdentity({ institution: "xp", lastFour, personName: name, personId: matches.length === 1 ? matches[0].id : null, modality, ownership, active: true });
        }}>{lastFour} · {name}</button>)}
      </div></details>
      <div className="mb-4 flex flex-wrap gap-2">{data?.identities.map(i => <button className="rounded border p-2 text-sm" key={i.id} onClick={() => setIdentity(i)}>
        {i.institution} · {i.lastFour} · {i.personName} · {i.active ? "Ativo" : "Inativo"}
      </button>)}</div>
      <div className="grid gap-3 md:grid-cols-3">
        <label>Instituição<select className={inputClassName} value={identity.institution} onChange={e => setIdentity({ ...identity, institution: e.target.value })}>
          {["xp", "nubank", "sicredi", "caixa", "mercado_pago"].map(k => <option key={k}>{k}</option>)}</select></label>
        <label>Final do cartão<input className={inputClassName} maxLength={4} pattern="[0-9]{4}" value={identity.lastFour} onChange={e => setIdentity({ ...identity, lastFour: e.target.value.replace(/\D/g, "") })} /></label>
        <SearchableSelect label="Pessoa cadastrada" value={identity.personId ?? ""} options={data?.people.map(p => ({ value: p.id, label: p.name })) ?? []}
          onChange={id => setIdentity({ ...identity, personId: id, personName: data?.people.find(p => p.id === id)?.name ?? "" })} />
        <label>Modalidade<select className={inputClassName} value={identity.modality} onChange={e => setIdentity({ ...identity, modality: e.target.value })}>
          {["credit_physical", "credit_digital", "credit_additional", "debit_digital", "debit_physical"].map(k => <option key={k} value={k}>{displayReportValue(k)}</option>)}</select></label>
        <label>Titularidade provável<select className={inputClassName} value={identity.ownership} onChange={e => setIdentity({ ...identity, ownership: e.target.value })}>
          {["personal", "family", "third_party", "shared"].map(k => <option key={k} value={k}>{displayReportValue(k)}</option>)}</select></label>
        <label><input type="checkbox" checked={identity.active} onChange={e => setIdentity({ ...identity, active: e.target.checked })} /> Associação ativa</label>
      </div>
      <div className="mt-3 flex gap-2"><ActionButton disabled={busy || identity.lastFour.length !== 4 || !identity.personId} onClick={() => void saveIdentity()}>Salvar associação</ActionButton>
        <ActionButton variant="secondary" onClick={() => setIdentity({ institution: "xp", lastFour: "", personId: null, personName: "", modality: "credit_additional", ownership: "family", active: true })}>Nova associação</ActionButton></div>
    </SectionCard></div></details>
    {detail && <Modal title={detail.merchant || detail.description} onClose={() => setDetailKey(null)}>
      <dl className="grid gap-3 text-sm sm:grid-cols-2">{Object.entries({
        Descrição: detail.description, Valor: money(detail.amountCents), Categoria: detail.category,
        Pessoa: detail.person || "A identificar", Titularidade: displayReportValue(detail.ownership),
        Instituição: detail.bank, Conta: detail.account, Cartão: detail.card, Final: detail.cardLastFour,
        Situação: displayReportValue(detail.stage), Origem: displayReportValue(detail.origin),
        Compra: detail.dates.purchase, Liquidação: detail.dates.settlement, Competência: detail.dates.competence,
        Vencimento: detail.dates.due, Fatura: detail.dates.invoice, Tags: detail.tags.join(", "), Evidência: detail.evidence,
      }).filter(([, value]) => value).map(([label, value]) => <div key={label}><dt className="font-semibold">{label}</dt><dd>{value}</dd></div>)}</dl>
      <a className="mt-4 inline-block font-semibold underline" href={detail.href}>Abrir módulo de origem</a>
    </Modal>}
  </div>;
}

function ReportMetric({ name, report }: { name: keyof typeof metricLabels; report: ReturnType<typeof buildReport> }) {
  const value = report.metrics[name];
  const delta = report.previous?.delta[name] as { absolute: number; percent: number | null } | undefined;
  return <div className="hub-report-metric">
    <p>{metricLabels[name]}</p>
    <strong className="mt-2 block">{value === null ? "Sem base suficiente" : name === "savingsRate" ? value.toFixed(1) + "%" : name === "purchases" ? value : money(value)}</strong>
    {delta ? <p className="mt-2 text-xs text-ink-600">{delta.percent === null ? "Sem base percentual" : `${delta.percent > 0 ? "+" : ""}${delta.percent.toFixed(1)}%`} <span>vs. período comparado</span></p> : <p className="mt-2 text-xs text-ink-600">No período selecionado</p>}
  </div>;
}
