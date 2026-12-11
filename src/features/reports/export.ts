import type { buildReport } from "./analytics";
import { displayReportValue, reportMetricLabels } from "./labels";
type Report = ReturnType<typeof buildReport>;
const safeCell = (value: unknown) => typeof value === "string" && /^\s*[=+@\-\t\r]/.test(value) ? "'" + value : value;
export function reportExportRows(report: Report) {
  return report.rows.map(row => ({
    ID: row.key, Descrição: row.description, Estabelecimento: row.merchant, Valor: row.amountCents / 100,
    Situação: displayReportValue(row.stage), Categoria: row.category, Pessoa: row.person, Titularidade: displayReportValue(row.ownership),
    Banco: row.bank, Conta: row.account, Cartão: row.card, Final: row.cardLastFour, Tags: row.tags.join(", "),
    Origem: row.origin, Compra: row.dates.purchase ?? "", Liquidação: row.dates.settlement ?? "",
    Vencimento: row.dates.due ?? "", Competência: row.dates.competence ?? "", Fatura: row.dates.invoice ?? "",
  }));
}
export function exportCsv(report: Report) {
  const rows = reportExportRows(report), keys = Object.keys(rows[0] ?? { ID: "" });
  const quote = (value: unknown) => '"' + String(safeCell(value) ?? "").replace(/"/g, '""') + '"';
  const csv = "\uFEFF" + [keys, ...rows.map(row => keys.map(key => row[key as keyof typeof row]))].map(row => row.map(quote).join(";")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a"); link.href = url; link.download = "hubvz-relatorio.csv"; link.click();
  URL.revokeObjectURL(url);
}
export async function exportExcel(report: Report) {
  const XLSX = await import("xlsx");
  const book = XLSX.utils.book_new();
  const add = (name: string, rows: Record<string, unknown>[]) => {
    const safe = rows.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, safeCell(v)])));
    const sheet = XLSX.utils.json_to_sheet(safe);
    for (const [key, cell] of Object.entries(sheet)) if (!key.startsWith("!") && cell?.t === "n" &&
      /Valor|Despesa|Receita|Total/.test(String(sheet[key.replace(/\d+/, "1")]?.v))) cell.z = '"R$" #,##0.00';
    sheet["!cols"] = Object.keys(safe[0] ?? {}).map(() => ({ wch: 24 }));
    XLSX.utils.book_append_sheet(book, sheet, name);
  };
  add("Indicadores", Object.entries(report.metrics).map(([name, value]) => ({ Indicador: reportMetricLabels[name as keyof typeof reportMetricLabels] ?? name,
    Valor: typeof value === "number" && !["purchases", "provisional", "savingsRate"].includes(name) ? value / 100 : value })));
  add("Movimentações", reportExportRows(report));
  for (const [name, key] of [["Categorias", "category"], ["Estabelecimentos", "merchant"], ["Pessoas", "person"]] as const)
    add(name, report.groups[key].map(row => ({ Nome: row.name, Despesa: row.expense / 100, Receita: row.income / 100, Quantidade: row.count })));
  add("Filtros e cobertura", [{ Filtros: JSON.stringify(report.filters), Gerado: report.fetchedAt, Alertas: report.warnings.join(" ") }]);
  if (report.previous) add("Comparação", [{ Período: report.previous.start + " a " + report.previous.end,
    Indicadores: JSON.stringify(report.previous.metrics), Diferenças: JSON.stringify(report.previous.delta) }]);
  XLSX.writeFile(book, "hubvz-relatorio.xlsx");
}
export async function exportPdf(report: Report, chart?: HTMLCanvasElement | null) {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF(), money = (n: number) => (n / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  let y = 20;
  function line(text: string, size = 10) {
    doc.setFontSize(size);
    for (const part of doc.splitTextToSize(text, 175) as string[]) {
      if (y > 275) { doc.addPage(); y = 20; }
      doc.text(part, 18, y); y += size * .5 + 2;
    }
  }
  doc.setFillColor(35, 35, 41); doc.rect(0, 0, 210, 36, "F");
  doc.setTextColor(255, 255, 255);
  line("HubVZ · Relatório financeiro", 19);
  doc.setTextColor(70, 70, 80); y = 46;
  line((report.filters.start || "Todo o histórico") + " a " + (report.filters.end || "hoje"));
  line("Gerado em " + new Date().toLocaleString("pt-BR", { timeZone: "America/Cuiaba" }));
  line("Filtros " + JSON.stringify(report.filters));
  line("Receita real " + money(report.metrics.realIncome) + " · Consumo pessoal " + money(report.metrics.personal));
  line("Terceiros " + money(report.metrics.thirdParty) + " · Saldo de caixa " + money(report.metrics.netCash));
  line("Reembolsos pendentes " + money(report.metrics.pendingReimbursements));
  for (const warning of report.warnings) line(warning, 8);
  if (report.previous) {
    line("Comparação de " + report.previous.start + " a " + report.previous.end);
    line("Receita anterior " + money(report.previous.metrics.realIncome) + " · Consumo anterior " + money(report.previous.metrics.personal));
  }
  if (chart) { if (y + 75 > 275) { doc.addPage(); y = 20; } doc.addImage(chart.toDataURL("image/png"), "PNG", 18, y, 175, 70); y += 78; }
  for (const [label, key] of [["Categorias", "category"], ["Estabelecimentos", "merchant"], ["Pessoas", "person"]] as const) {
    line(label, 13);
    for (const row of report.groups[key]) line(row.name + " · " + money(row.expense) + " · " + row.count + " lançamentos");
  }
  for (let page = 1; page <= doc.getNumberOfPages(); page++) {
    doc.setPage(page); doc.setDrawColor(225, 225, 230); doc.line(18, 283, 193, 283);
    doc.setTextColor(105, 105, 115); doc.setFontSize(8); doc.text("HUBVZ  /  FINANCEIRO PESSOAL", 18, 290); doc.text(page + " / " + doc.getNumberOfPages(), 180, 290);
  }
  doc.save("hubvz-relatorio.pdf");
}
