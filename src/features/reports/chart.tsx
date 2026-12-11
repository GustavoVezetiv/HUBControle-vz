"use client";
import { useEffect, useMemo, useRef, useState } from "react";
type Datum = { name: string; expense: number; income: number; count: number };
const brl = (value: number) => (value / 100).toLocaleString("pt-BR", { notation: "compact", maximumFractionDigits: 1 });
export function ReportChart({ rows, mode, onSelect }: { rows: Datum[]; mode: string; onSelect: (name: string) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(800), [theme, setTheme] = useState(0);
  const circular = mode === "pie" || mode === "donut";
  const shown = useMemo(() => rows.slice(0, mode === "line" || mode === "area" ? 60 : width < 560 ? 6 : 12), [rows, mode, width]);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const resize = new ResizeObserver(entries => setWidth(Math.max(260, Math.floor(entries[0].contentRect.width))));
    resize.observe(canvas);
    const observer = new MutationObserver(() => setTheme(t => t + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => { resize.disconnect(); observer.disconnect(); };
  }, []);
  useEffect(() => {
    const canvas = ref.current, ctx = canvas?.getContext("2d");
    if (!ctx || !canvas) return;
    const height = 290, ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = width * ratio; canvas.height = height * ratio; ctx.scale(ratio, ratio);
    const css = getComputedStyle(document.documentElement), token = (name: string) => css.getPropertyValue(name).trim();
    const bg = token("--hub-chart-bg") || "#fff", ink = token("--hub-chart-ink") || "#64646e";
    const colors = [token("--hub-chart-expense") || "#477f72", token("--hub-chart-income") || "#647fbb", "#9d8ab5", "#b6a17b", "#ae8389", "#8b9c8a"];
    ctx.fillStyle = bg; ctx.fillRect(0, 0, width, height); ctx.font = "11px system-ui, sans-serif";
    if (!shown.length || !shown.some(row => row.expense || row.income)) {
      ctx.fillStyle = ink; ctx.textAlign = "center"; ctx.fillText("Sem valores financeiros para este gráfico no período.", width / 2, height / 2); return;
    }
    if (circular) {
      const total = shown.reduce((sum, row) => sum + row.expense, 0), cx = width / 2, cy = 140, radius = 110;
      let angle = -Math.PI / 2;
      shown.forEach((row, index) => {
        const next = angle + (total ? row.expense / total * Math.PI * 2 : 0);
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, radius, angle, next); ctx.closePath();
        ctx.fillStyle = colors[index % colors.length]; ctx.fill(); ctx.strokeStyle = bg; ctx.lineWidth = 3; ctx.stroke(); angle = next;
      });
      if (mode === "donut") {
        ctx.beginPath(); ctx.arc(cx, cy, 76, 0, Math.PI * 2); ctx.fillStyle = bg; ctx.fill();
        ctx.textAlign = "center"; ctx.fillStyle = ink; ctx.fillText("DESPESAS", cx, cy - 10);
        ctx.font = "600 23px system-ui, sans-serif"; ctx.fillText("R$ " + brl(total), cx, cy + 20);
      }
      return;
    }
    const left = 55, bottom = 250, plot = width - left - 15, step = plot / Math.max(shown.length, 1);
    const rawMax = Math.max(1, ...shown.map(r => mode === "stacked" ? r.expense + r.income : Math.max(r.expense, r.income)));
    const max = rawMax * 1.12;
    for (let i = 0; i <= 4; i++) {
      const y = 25 + i * 225 / 4;
      ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(width - 8, y); ctx.strokeStyle = token("--hub-chart-grid") || "#eee"; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = ink; ctx.textAlign = "right"; ctx.fillText(brl(max * (4 - i) / 4), left - 9, y + 4);
    }
    ctx.textAlign = "center";
    shown.forEach((row, i) => { if (shown.length <= 12 || i % Math.ceil(shown.length / 8) === 0) {
      ctx.fillStyle = ink; ctx.fillText(row.name.slice(0, Math.max(4, Math.floor(step / 6))), left + (i + .5) * step, 275);
    } });
    for (const [field, color] of [["expense", colors[0]], ["income", colors[1]]] as const) {
      if (mode === "line" || mode === "area") {
        ctx.beginPath(); shown.forEach((row, i) => {
          const x = left + (i + .5) * step, y = bottom - row[field] / max * 225;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }); ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.lineJoin = "round"; ctx.stroke();
        if (mode === "area") {
          ctx.lineTo(left + (shown.length - .5) * step, bottom); ctx.lineTo(left + step / 2, bottom); ctx.closePath();
          ctx.globalAlpha = .12; ctx.fillStyle = color; ctx.fill(); ctx.globalAlpha = 1;
        }
      } else shown.forEach((row, i) => {
        const h = row[field] / max * 225, offset = mode === "stacked" && field === "income" ? row.expense / max * 225 : 0;
        const w = Math.min(mode === "stacked" ? step * .6 : step * .3, 44);
        const x = left + (i + .5) * step + (mode === "stacked" ? -w / 2 : field === "expense" ? -w - 2 : 2);
        ctx.fillStyle = color; ctx.beginPath(); ctx.roundRect(x, bottom - h - offset, w, h, [3, 3, 0, 0]); ctx.fill();
      });
    }
  }, [shown, mode, width, theme, circular]);
  function select(event: React.MouseEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width * width, y = (event.clientY - rect.top) / rect.height * 290;
    if (circular) {
      const dx = x - width / 2, dy = y - 140, distance = Math.hypot(dx, dy);
      if (distance > 110 || mode === "donut" && distance < 76) return;
      const total = shown.reduce((n, r) => n + r.expense, 0);
      let target = ((Math.atan2(dy, dx) + Math.PI / 2 + Math.PI * 2) % (Math.PI * 2)) / (Math.PI * 2) * total;
      for (const row of shown) { target -= row.expense; if (target < 0) { onSelect(row.name); break; } }
    } else if (x >= 55 && y < 252) {
      const row = shown[Math.floor((x - 55) / ((width - 70) / shown.length))]; if (row) onSelect(row.name);
    }
  }
  return <div>
    {!circular && <div className="hub-chart-legend"><span><i style={{ background: "var(--hub-chart-expense)" }} />Despesas</span><span><i style={{ background: "var(--hub-chart-income)" }} />Receita real</span></div>}
    <canvas ref={ref} height={290} data-report-chart style={{ width: "100%", height: 290 }} onClick={select} className="block cursor-pointer" aria-label="Gráfico financeiro. Use os botões de grupo abaixo para consultar valores e detalhar com o teclado." role="img" />
    <div className="mt-3 flex flex-wrap gap-2">{shown.map(row => <button type="button" key={row.name} className="hub-filter-chip rounded px-3 py-1 text-xs" onClick={() => onSelect(row.name)}>
      {row.name} · {(row.expense / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}
    </button>)}</div>
    {rows.length > shown.length && <p className="mt-3 text-xs text-ink-600">Exibindo {shown.length} de {rows.length} grupos. A tabela e as exportações incluem a seleção completa.</p>}
  </div>;
}
