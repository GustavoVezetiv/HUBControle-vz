import type { McpTool } from "./tools";
import type { AppSupabaseClient } from "../shared/types";
import { buildReport, reportModules, validateReportFilters } from "../reports/analytics";
import { loadReportData } from "../reports/source";
import { potentialReportDuplicates } from "../reports/classification";
import { saveReportSetting } from "../reports/settings";
const array = { type: "array", maxItems: 100, items: { type: "string" } };
const properties = {
  start: { type: "string", format: "date" }, end: { type: "string", format: "date" },
  compareStart: { type: "string", format: "date" }, compareEnd: { type: "string", format: "date" },
  proportional: { type: "boolean" }, search: { type: "string" },
  granularity: { type: "string", enum: ["day", "week", "month", "year"] },
  basis: { type: "string", enum: ["purchase", "settlement", "competence", "due", "invoice"] },
  module: { type: "string", enum: Object.keys(reportModules) },
  categories: array, merchants: array, banks: array, accounts: array, cards: array, people: array,
  ownerships: array, tags: array, types: array, statuses: array, origins: array, stages: array,
  minAmount: { anyOf: [{ type: "string" }, { type: "number" }] },
  maxAmount: { anyOf: [{ type: "string" }, { type: "number" }] },
  amount: { anyOf: [{ type: "string" }, { type: "number" }] },
  offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 },
};
const read = (name: string, description: string, inputSchema: Record<string, unknown>): McpTool => ({
  name, description, inputSchema, securitySchemes: [{ type: "oauth2", scopes: ["mcp:read"] }],
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
});
export const reportTools: McpTool[] = [
  read("hub_get_financial_report", "Indicadores, despesas por categoria, estabelecimento, pessoa e cartão, comparativos e qualidade. Usa as regras e filtros da Central de Relatórios. Valores monetários em centavos. Origens não importadas são referências.", {
    type: "object", properties, additionalProperties: false,
  }),
  read("hub_get_card_identities", "Consulta associações de finais de cartão e pessoas, com modalidade, versão e estado. A associação sugere titularidade e preserva exceções confirmadas.", {
    type: "object", properties: {}, additionalProperties: false,
  }),
  {
    name: "hub_save_report_setting", description: "Salva uma associação de cartão ou anotação analítica explicitamente confirmada. Exige versão ao editar. Anotações analíticas afetam os relatórios e mantêm o lançamento financeiro original.",
    inputSchema: { type: "object", additionalProperties: false, required: ["confirm", "value"], properties: {
      confirm: { type: "boolean", const: true }, id: { type: "string", format: "uuid" },
      expectedUpdatedAt: { type: "string" }, value: {
        type: "object", properties: {
          kind: { type: "string", enum: ["card_identity", "annotation"] }, key: { type: "string" },
          institution: { type: "string" }, lastFour: { type: "string", pattern: "^[0-9]{4}$" },
          personId: { anyOf: [{ type: "string", format: "uuid" }, { type: "null" }] }, personName: { type: "string" },
          ownership: { type: "string", enum: ["personal", "family", "third_party", "shared"] },
          modality: { type: "string" }, active: { type: "boolean" }, tags: array,
          categoryId: { type: "string", format: "uuid" },
        }, required: ["kind"], additionalProperties: false,
      },
    } },
    securitySchemes: [{ type: "oauth2", scopes: ["mcp:read", "mcp:write"] }],
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
];
export const isReportTool = (name: string) => reportTools.some(t => t.name === name);
export function validateReportTool(name: string, args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Argumentos inválidos.");
  const value = args as Record<string, unknown>;
  if (name === "hub_get_card_identities") {
    if (Object.keys(value).length) throw new Error("Sem parâmetros.");
  } else if (name === "hub_save_report_setting") {
    if (value.confirm !== true || !value.value || typeof value.value !== "object") throw new Error("Confirme explicitamente o cadastro.");
    if (Object.keys(value).some(k => !["confirm", "id", "expectedUpdatedAt", "value"].includes(k))) throw new Error("Parâmetro desconhecido.");
  } else {
    if (Object.keys(value).some(k => !Object.hasOwn(properties, k))) throw new Error("Filtro desconhecido.");
    validateReportFilters(value);
    if (value.limit !== undefined && (!Number.isInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > 100) ||
      value.offset !== undefined && (!Number.isInteger(value.offset) || Number(value.offset) < 0)) throw new Error("Paginação inválida.");
  }
  return value;
}
export async function runReportTool(name: string, args: Record<string, unknown>, context: { client: AppSupabaseClient; userId: string }) {
  validateReportTool(name, args);
  if (name === "hub_save_report_setting") return { id: await saveReportSetting(context.client, args) };
  const data = await loadReportData(context.client, context.userId);
  if (name === "hub_get_card_identities") return { identities: data.identities };
  const { offset = 0, limit = 20, ...filters } = args;
  const report = buildReport(data, filters);
  return { ...report, duplicates: potentialReportDuplicates(report.rows), offset, limit,
    rows: report.rows.slice(Number(offset), Number(offset) + Number(limit)) };
}
