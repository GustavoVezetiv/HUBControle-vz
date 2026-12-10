"use client";
import { useEffect, useRef } from "react";
type Datum = { name: string; expense: number; income: number; count: number };
export function ReportChart({ rows, mode, onSelect }: { rows: Datum[]; mode: string; onSelect: (name: string) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const shown = rows.slice(0, mode === "line" || mode === "area" ? 60 : 12);
  useEffect(() => {
    const canvas = ref.current, ctx = canvas?.getContext("2d");
    if (!ctx || !canvas) return;
    ctx.clearRect(0, 0, 1000, 330); ctx.fillStyle = "#f8fafc"; ctx.fillRect(0, 0, 1000, 330);
    const max = Math.max(1, ...shown.map(r => r.expense + r.income));
    const colors = ["#0f766e", "#2563eb", "#7c3aed", "#ea580c", "#be123c", "#4d7c0f"];
    ctx.font = "13px sans-serif";
    if (mode === "pie" || mode === "donut") {
      const total = shown.reduce((n, r) => n + r.expense, 0);
      let angle = -Math.PI / 2;
      shown.forEach((row, i) => {
        const next = angle + (total ? row.expense / total * Math.PI * 2 : 0);
        ctx.beginPath(); ctx.moveTo(200, 165); ctx.arc(200, 165, 140, angle, next); ctx.closePath();
        ctx.fillStyle = colors[i % colors.length]; ctx.fill(); angle = next;
        ctx.fillRect(415, 15 + i * 24, 12, 12);
        ctx.fillStyle = "#0f172a"; ctx.fillText(row.name.slice(0, 45), 435, 26 + i * 24);
      });
      if (mode === "donut") { ctx.beginPath(); ctx.arc(200, 165, 75, 0, Math.PI * 2); ctx.fillStyle = "#f8fafc"; ctx.fill(); }
    } else {
      const width = 900 / Math.max(shown.length, 1);
      shown.forEach((row, i) => {
        const x = 55 + i * width;
        ctx.fillStyle = "#334155"; ctx.fillText(row.name.slice(0, 13), x, 310);
      });
      for (const [field, color] of [["expense", "#0f766e"], ["income", "#2563eb"]] as const) {
        if (mode === "line" || mode === "area") {
          ctx.beginPath();
          shown.forEach((row, i) => {
            const x = 55 + i * width + width / 2, y = 285 - row[field] / max * 240;
            if (!i) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          });
          ctx.strokeStyle = color; ctx.lineWidth = 3; ctx.stroke();
          if (mode === "area" && shown.length) {
            ctx.lineTo(55 + (shown.length - .5) * width, 285); ctx.lineTo(55 + width / 2, 285); ctx.closePath();
            ctx.globalAlpha = .18; ctx.fillStyle = color; ctx.fill(); ctx.globalAlpha = 1;
          }
        } else shown.forEach((row, i) => {
          const height = row[field] / max * 240;
          const offset = mode === "stacked" && field === "income" ? row.expense / max * 240 : 0;
          const x = 55 + i * width + (mode !== "stacked" && field === "income" ? width * .4 : 0);
          ctx.fillStyle = color; ctx.fillRect(x, 285 - height - offset, width * (mode === "stacked" ? .7 : .35), height);
        });
      }
    }
  }, [shown, mode]);
  return <div>
    <canvas ref={ref} width={1000} height={330} data-report-chart className="w-full rounded-lg" aria-label="Gráfico de despesas em verde e receitas em azul. Use os itens abaixo para detalhar." role="img" />
    <div className="mt-3 flex flex-wrap gap-2">{shown.map(row => <button type="button" key={row.name}
      className="hub-filter-chip rounded px-3 py-1 text-sm" onClick={() => onSelect(row.name)}>
      {row.name} · {(row.expense / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}
    </button>)}</div>
    {rows.length > shown.length && <p className="mt-2 text-xs">Gráfico com os primeiros {shown.length} grupos. A tabela e as exportações incluem todos os grupos filtrados.</p>}
  </div>;
}
