import { randomUUID } from "node:crypto";
import { calculateReimbursementInterest } from "../reimbursements/interest";
import type { AppSupabaseClient } from "../shared/types";
import type { Json } from "@/lib/supabase/types";
import { classifyBillMovement } from "../pluggy/bill-movement";
import { pluggyConfig } from "../pluggy/config";
import { confirmReimbursementSettlement, createMcpActionRequest, getMcpActionRequest } from "./admin";
import { signMcpIntent, verifyMcpIntent } from "./security";
import type { McpTool } from "./tools";

const prepareName = "hub_prepare_reimbursement_settlement";
const confirmName = "hub_confirm_reimbursement_settlement";
const approval = "CONFIRMO A BAIXA";
const openStatuses = new Set(["expected", "partial", "late", "overdue"]);
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const keyPattern = /^[a-z0-9][a-z0-9._:-]{7,99}$/i;
const bankKeyPattern = /^pluggy:(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:){2}[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type Args = Record<string, unknown>;
type Context = { client: AppSupabaseClient; userId: string };
type Target = { id: string; expectedUpdatedAt: string; amountCents?: number };
type Expense = { table: "accounts_payable" | "credit_card_transactions"; id: string; expectedUpdatedAt: string };
type BankSource = { sourceKey: string; expectedUpdatedAt: string };
type Selection = {
  personId: string;
  kind: "payment" | "compensation";
  effectiveDate: string;
  amountCents: number;
  idempotencyKey: string;
  allocation: "automatic" | "manual";
  titles: Target[];
  method?: string;
  notes?: string;
  expense?: Expense;
  bankSource?: BankSource;
};

const object = (properties: Args, required: string[]) => ({ type: "object", additionalProperties: false, properties, required });
const string = { type: "string" };
const uuid = { type: "string", format: "uuid" };
const cents = { type: "integer", minimum: 1, maximum: 100_000_000_000 };
const enumeration = (...values: string[]) => ({ type: "string", enum: values });

export const reimbursementSettlementTools: McpTool[] = [
  {
    name: prepareName,
    description: "Prepara baixa de reembolsos da mesma pessoa. payment cria uma única entrada vinculada, com opção de vincular um crédito Meu Pluggy. compensation usa uma despesa existente e não cria entrada. Informe centavos e os IDs e versões dos títulos. Distribui pelo vencimento mais antigo ou pelos valores manuais. Apresente a proposta antes de pedir aprovação.",
    inputSchema: object({
      personId: uuid, kind: enumeration("payment", "compensation"), effectiveDate: { ...string, format: "date" },
      amountCents: cents, idempotencyKey: { ...string, description: "Use a mesma chave para repetir a mesma baixa." },
      allocation: enumeration("automatic", "manual"),
      titles: { type: "array", minItems: 1, maxItems: 50, items: object({ id: uuid, expectedUpdatedAt: string, amountCents: cents }, ["id", "expectedUpdatedAt"]) },
      method: string, notes: string,
      expense: object({ table: enumeration("accounts_payable", "credit_card_transactions"), id: uuid, expectedUpdatedAt: string }, ["table", "id", "expectedUpdatedAt"]),
      bankSource: object({ sourceKey: string, expectedUpdatedAt: string }, ["sourceKey", "expectedUpdatedAt"]),
    }, ["personId", "kind", "effectiveDate", "amountCents", "idempotencyKey", "allocation", "titles"]),
    securitySchemes: [{ type: "oauth2", scopes: ["mcp:read", "mcp:write"] }],
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: confirmName,
    description: "Executa a baixa de reembolsos da proposta exata após a aprovação explícita do usuário. Repetir a confirmação devolve o resultado salvo.",
    inputSchema: object({ confirmationId: uuid, confirmationText: enumeration(approval) }, ["confirmationId", "confirmationText"]),
    securitySchemes: [{ type: "oauth2", scopes: ["mcp:read", "mcp:write"] }],
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
];

export const isReimbursementSettlementTool = (name: string) => name === prepareName || name === confirmName;

const isObject = (value: unknown): value is Args => Boolean(value && typeof value === "object" && !Array.isArray(value));
const matches = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.test(value);
const knownKeys = (value: Args, keys: string[]) => Object.keys(value).every((key) => keys.includes(key));
const validCents = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= cents.maximum;
const validTime = (value: unknown) => typeof value === "string" && value.length <= 60 && Number.isFinite(Date.parse(value));
const validDate = (value: unknown) => matches(value, /^\d{4}-\d{2}-\d{2}$/) && validTime(value) && new Date(String(value)).toISOString().slice(0, 10) === value;
const optionalText = (value: unknown, max: number) => value === undefined || (typeof value === "string" && value.length <= max);

export function validateReimbursementSettlementTool(name: string, value: unknown): Args {
  if (!isObject(value)) throw new Error("Informe os argumentos da baixa.");
  if (name === confirmName) {
    if (!knownKeys(value, ["confirmationId", "confirmationText"]) || !matches(value.confirmationId, uuidPattern) || value.confirmationText !== approval) {
      throw new Error("É necessária a aprovação explícita da proposta.");
    }
    return value;
  }
  if (!knownKeys(value, ["personId", "kind", "effectiveDate", "amountCents", "idempotencyKey", "allocation", "titles", "method", "notes", "expense", "bankSource"]) ||
      !matches(value.personId, uuidPattern) || !matches(value.idempotencyKey, keyPattern) || !validDate(value.effectiveDate) || !validCents(value.amountCents) ||
      !["payment", "compensation"].includes(String(value.kind)) || !["manual", "automatic"].includes(String(value.allocation)) ||
      !optionalText(value.method, 100) || !optionalText(value.notes, 1000) || !Array.isArray(value.titles) || value.titles.length < 1 || value.titles.length > 50) {
    throw new Error("Informe pessoa, valor em centavos, data, distribuição e uma chave de idempotência válidos.");
  }
  if (value.titles.some((row) => !isObject(row) || !knownKeys(row, ["id", "expectedUpdatedAt", "amountCents"]) ||
      !matches(row.id, uuidPattern) || !validTime(row.expectedUpdatedAt) ||
      (value.allocation === "manual" ? !validCents(row.amountCents) : row.amountCents !== undefined)) ||
      new Set(value.titles.map((row) => String(row.id).toLowerCase())).size !== value.titles.length) {
    throw new Error("Selecione títulos distintos com suas versões. Na distribuição manual, informe o valor de cada título.");
  }
  if (value.kind === "compensation") {
    const expense = value.expense;
    if (!isObject(expense) || !knownKeys(expense, ["table", "id", "expectedUpdatedAt"]) ||
        !["accounts_payable", "credit_card_transactions"].includes(String(expense.table)) ||
        !matches(expense.id, uuidPattern) || !validTime(expense.expectedUpdatedAt) || value.bankSource !== undefined || value.method !== undefined ||
        typeof value.notes !== "string" || value.notes.trim().length < 3) {
      throw new Error("Compensação exige uma despesa oficial, sua versão e uma justificativa.");
    }
  } else if (value.expense !== undefined || (value.bankSource !== undefined &&
      (!isObject(value.bankSource) || !knownKeys(value.bankSource, ["sourceKey", "expectedUpdatedAt"]) ||
       !matches(value.bankSource.sourceKey, bankKeyPattern) || !validTime(value.bankSource.expectedUpdatedAt)))) {
    throw new Error("Origem bancária ou despesa incompatível com o pagamento.");
  }
  return value;
}

function secret() {
  const key = process.env.MCP_CONFIRMATION_SECRET?.trim();
  if (!key || key.length < 32) throw new Error("Confirmação MCP indisponível.");
  return key;
}

const toCents = (value: number) => Math.round(value * 100);

async function verifyBankSource(ctx: Context, source: BankSource, cents: number, effectiveDate: string) {
  if (pluggyConfig().ownerId !== ctx.userId) throw new Error("Integração Meu Pluggy indisponível para o usuário.");
  const { data, error } = await ctx.client.from("import_rows").select("updated_at,mapped_data,target_entity_id")
    .eq("user_id", ctx.userId).eq("mapped_data->>source", "pluggy").eq("mapped_data->>source_key", source.sourceKey).maybeSingle();
  const meta = data?.mapped_data;
  const raw = isObject(meta) && isObject(meta.latest_raw) ? meta.latest_raw : null;
  if (error || !data || !isObject(meta) || !raw || data.updated_at !== source.expectedUpdatedAt || data.target_entity_id ||
      meta.account_type !== "BANK" || ["reconciled", "invoice_payment", "own_transfer"].includes(String(meta.state)) ||
      raw.type !== "CREDIT" || raw.status !== "POSTED" || raw.currencyCode !== "BRL" ||
      classifyBillMovement(raw, "BANK") === "payment" || toCents(Number(raw.amount)) !== cents || String(raw.date).slice(0, 10) !== effectiveDate) {
    throw new Error("A origem deve ser um crédito bancário em BRL, liquidado e ainda sem vínculo, com o mesmo valor e data.");
  }
}

async function prepare(ctx: Context, input: Selection) {
  const { client, userId } = ctx;
  const [person, selected] = await Promise.all([
    client.from("people").select("id,name").eq("user_id", userId).eq("id", input.personId).maybeSingle(),
    client.from("reimbursements").select("*").eq("user_id", userId).eq("person_id", input.personId).is("archived_at", null)
      .in("id", input.titles.map((row) => row.id)).order("expected_date", { nullsFirst: false }).order("created_at").order("id"),
  ]);
  if (person.error || !person.data || selected.error || selected.data?.length !== input.titles.length) throw new Error("Pessoa ou títulos indisponíveis.");
  const selectedById = new Map(input.titles.map((row) => [row.id.toLowerCase(), row]));
  const [year, month, day] = input.effectiveDate.split("-").map(Number);
  const asOf = new Date(year, month - 1, day, 12);
  let remaining = input.amountCents;
  const allocations = selected.data.map((row) => {
    const supplied = selectedById.get(row.id.toLowerCase());
    const open = calculateReimbursementInterest(row, asOf);
    const available = toCents(input.kind === "payment" ? open.totalOpen : open.principalOpen);
    if (!supplied || !openStatuses.has(row.status) || row.updated_at !== supplied.expectedUpdatedAt || available <= 0) {
      throw new Error("Título sem saldo ou alterado. Consulte novamente os reembolsos em aberto.");
    }
    if (input.expense && (input.expense.table === "accounts_payable" ? row.account_payable_id : row.credit_card_transaction_id) === input.expense.id) {
      throw new Error("A compensação exige outra despesa, distinta da obrigação original.");
    }
    const amountCents = input.allocation === "manual" ? supplied.amountCents! : Math.min(remaining, available);
    if (amountCents > available || amountCents > remaining) throw new Error("A distribuição ultrapassa o saldo do título ou o valor da baixa.");
    remaining -= amountCents;
    const nextOpen = calculateReimbursementInterest({ ...row,
      received_amount: row.received_amount + (input.kind === "payment" ? amountCents / 100 : 0),
      compensated_amount: (row.compensated_amount ?? 0) + (input.kind === "compensation" ? amountCents / 100 : 0),
    }, asOf);
    return { id: row.id, description: row.description, expectedUpdatedAt: row.updated_at, amountCents,
      principalCents: toCents(row.expected_amount), openBeforeCents: toCents(open.totalOpen),
      openAfterCents: toCents(nextOpen.totalOpen) };
  });
  if (remaining !== 0) throw new Error("A distribuição deve totalizar o valor da baixa sem exceder o saldo selecionado.");
  if (input.bankSource) await verifyBankSource(ctx, input.bankSource, input.amountCents, input.effectiveDate);
  if (input.expense) {
    const expense = await client.from(input.expense.table).select("id,amount,updated_at").eq("user_id", userId)
      .eq("id", input.expense.id).is("archived_at", null).maybeSingle();
    if (expense.error || !expense.data || expense.data.updated_at !== input.expense.expectedUpdatedAt || toCents(Number(expense.data.amount)) < input.amountCents) {
      throw new Error("Despesa alterada, indisponível ou inferior ao valor da compensação.");
    }
  }

  const titleAllocations = allocations.filter((row) => row.amountCents > 0);
  const payload = {
    personId: person.data.id, kind: input.kind, effectiveDate: input.effectiveDate, amountCents: input.amountCents,
    idempotencyKey: input.idempotencyKey, method: input.method?.trim() || null, notes: input.notes?.trim() || null,
    expense: input.expense ?? null, bankSource: input.bankSource ?? null,
    titles: titleAllocations.map(({ id, amountCents, expectedUpdatedAt }) => ({ id, amountCents, expectedUpdatedAt })),
  };
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const signature = signMcpIntent({ id, userId, toolName: prepareName, arguments: payload, expiresAt }, secret());
  await createMcpActionRequest({ id, user_id: userId, tool_name: prepareName, arguments: payload as Json, expires_at: expiresAt, intent_signature: signature });
  return {
    confirmationId: id, expiresAt, confirmationText: approval,
    person: { id: person.data.id, name: person.data.name }, kind: input.kind, amountCents: input.amountCents,
    effectiveDate: input.effectiveDate, expense: input.expense ?? null, bankSource: input.bankSource ?? null,
    notes: payload.notes, titles: allocations, incomeEntries: input.kind === "payment" ? 1 : 0, newReimbursements: 0,
  };
}

export async function runReimbursementSettlementTool(name: string, args: Args, ctx: Context) {
  if (name === prepareName) return prepare(ctx, args as Selection);
  if (args.confirmationText !== approval) throw new Error("É necessária a aprovação explícita da proposta.");
  const id = String(args.confirmationId);
  const request = await getMcpActionRequest(ctx.userId, id);
  const row = request.data;
  if (request.error || !row || row.tool_name !== prepareName || !isObject(row.arguments) ||
      !verifyMcpIntent({ id, userId: ctx.userId, toolName: prepareName, arguments: row.arguments, expiresAt: row.expires_at }, row.intent_signature, secret())) {
    throw new Error("Proposta inválida ou indisponível para este usuário.");
  }
  if (row.status === "pending" && row.arguments.bankSource && pluggyConfig().ownerId !== ctx.userId) {
    throw new Error("Proprietário da integração Meu Pluggy alterado.");
  }
  const result = await confirmReimbursementSettlement(ctx.userId, id, row.intent_signature);
  if (result.error) {
    throw new Error(result.error.code === "40001" ? "Título, origem ou despesa alterados. Consulte novamente e prepare outra proposta." :
      result.error.code === "23505" ? "A origem já foi conciliada, a despesa já foi compensada ou a chave foi usada para outra operação." :
      "Não foi possível confirmar a baixa. Confira a validade e a distribuição da proposta.");
  }
  return result.data;
}
