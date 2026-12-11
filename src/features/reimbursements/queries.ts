import type {
  ReimbursementBulkReceiptValues,
  GroupedReimbursementValues,
  ReimbursementGeneratedLinkValues,
  ReimbursementFormValues,
  ReimbursementRenegotiationValues,
  ReimbursementRow,
} from "@/features/reimbursements/types";
import { safeLogAction, safeLogCreate, safeLogFieldDiffs } from "@/features/audit/logger";
import { createLinkedEntry, logFinancialLinkCreated, logFinancialLinkUpdated } from "@/features/linked-entries/queries";
import type { AppSupabaseClient } from "@/features/shared/types";
import { archiveRecord, restoreArchivedRecord } from "@/features/shared/archive";
import { paginatedRows } from "@/features/shared/paginated-rows";
import { findOrCreateInvoiceForTransactionDate } from "@/features/invoices/auto-invoices";
import { getFifthBusinessDayOfNextMonth } from "@/features/reimbursements/carryover-date";
import { calculateReimbursementInterest } from "@/features/reimbursements/interest";
import type { CreditCardTransaction } from "@/lib/supabase/types";

export type GenerateRecurringReimbursementsResult = {
  created: number;
  skipped: number;
  error: { message: string } | null;
};

type FinancialLinkSyncResult = {
  error: { message: string } | null;
  invoiceId: string | null;
  transactionId: string | null;
};

export async function listReimbursements(client: AppSupabaseClient) {
  return paginatedRows((from, to) => client.from("reimbursements").select("*", { count: "exact" }).is("archived_at", null)
    .order("expected_date", { ascending: true }).order("id").range(from, to));
}

export async function listReimbursementSupportData(client: AppSupabaseClient) {
  const [people, transactions, accounts, income, categories, cards, invoices] = await Promise.all([
    client.from("people").select("id,name,relationship_type,is_active").order("name", { ascending: true }),
    client
      .from("credit_card_transactions")
      .select("id,credit_card_id,invoice_id,category_id,description,amount,transaction_date,reimbursement_id,is_reimbursable")
      .is("archived_at", null)
      .order("transaction_date", { ascending: false }),
    client.from("accounts_payable").select("id,title,amount,due_date,status,reimbursement_id").order("due_date", { ascending: false }),
    client.from("income_sources").select("id,name,amount").order("expected_date", { ascending: false }),
    client
      .from("categories")
      .select("id,name,type,color,icon,scopes")
      .eq("is_active", true)
      .order("name", { ascending: true }),
    client.from("credit_cards").select("id,name,issuer").eq("is_active", true).order("name", { ascending: true }),
    client
      .from("credit_card_invoices")
      .select("id,credit_card_id,reference_month,due_date,status,total_amount")
      .is("archived_at", null)
      .neq("status", "cancelled")
      .order("due_date", { ascending: false }),
  ]);

  return { people, transactions, accounts, income, categories, cards, invoices };
}

export async function createReimbursement(
  client: AppSupabaseClient,
  userId: string,
  values: ReimbursementFormValues,
) {
  const result = await client.from("reimbursements").insert(toPayload(userId, values)).select("*").single();
  if (!result.error && result.data) {
    await safeLogCreate(client, userId, "reimbursements", result.data.id, result.data);
  }
  return result;
}

export async function createGroupedReimbursements(
  client: AppSupabaseClient,
  userId: string,
  values: GroupedReimbursementValues,
) {
  const personIds = [...new Set(values.person_ids.filter(Boolean))];
  const amount = Number(values.amount_per_person || 0);
  const description = values.description.trim();

  if (personIds.length === 0 || !description || !values.expected_date || !Number.isFinite(amount) || amount <= 0) {
    return { data: null, error: { message: "Informe descrição, valor por pessoa, data prevista e ao menos uma pessoa." } };
  }

  const peopleResult = await client
    .from("people")
    .select("id")
    .eq("user_id", userId)
    .in("id", personIds);

  if (peopleResult.error || (peopleResult.data?.length ?? 0) !== personIds.length) {
    console.error("Erro técnico ao validar pessoas do lançamento agrupado:", peopleResult.error);
    return { data: null, error: { message: "Uma ou mais pessoas selecionadas não estão disponíveis." } };
  }

  const totalAmount = roundCurrency(amount * personIds.length);
  const groupResult = await client
    .from("reimbursement_groups")
    .insert({
      user_id: userId,
      category_id: values.category_id || null,
      description,
      expected_date: values.expected_date,
      total_amount: totalAmount,
      notes: values.notes.trim() || null,
    })
    .select("*")
    .single();

  if (groupResult.error || !groupResult.data) {
    console.error("Erro técnico ao criar grupo de reembolsos:", groupResult.error);
    return { data: null, error: { message: "Não foi possível criar o grupo de reembolsos." } };
  }

  const rows = personIds.map((personId) => ({
    user_id: userId,
    person_id: personId,
    category_id: values.category_id || null,
    source_type: "reimbursement_group" as const,
    source_id: groupResult.data.id,
    reimbursement_group_id: groupResult.data.id,
    description,
    expected_amount: amount,
    received_amount: 0,
    status: "expected",
    expected_date: values.expected_date,
    notes: values.notes.trim() || null,
  }));

  const insertResult = await client.from("reimbursements").insert(rows).select("*");
  if (insertResult.error) {
    console.error("Erro técnico ao criar títulos agrupados de reembolso:", insertResult.error);
    await client.from("reimbursement_groups").delete().eq("user_id", userId).eq("id", groupResult.data.id);
    return { data: null, error: { message: "Não foi possível criar os títulos para as pessoas selecionadas." } };
  }

  await safeLogCreate(client, userId, "reimbursement_groups", groupResult.data.id, groupResult.data, {
    people_count: personIds.length,
    total_amount: totalAmount,
  });
  await Promise.all(
    (insertResult.data ?? []).map((row) =>
      safeLogCreate(client, userId, "reimbursements", row.id, row, { reimbursement_group_id: groupResult.data.id }),
    ),
  );

  return { data: { group: groupResult.data, reimbursements: insertResult.data ?? [], totalAmount }, error: null };
}

export async function updateReimbursement(
  client: AppSupabaseClient,
  id: string,
  values: ReimbursementFormValues,
) {
  const current = await client.from("reimbursements").select("*").eq("id", id).single();

  if (current.error || !current.data) {
    console.error("Erro técnico ao carregar reembolso atual para atualização:", current.error);
    return { data: null, error: { message: "Não foi possível carregar o reembolso atual." } };
  }

  const result = await client
    .from("reimbursements")
    .update(toPayload(undefined, values, current.data))
    .eq("id", id)
    .select("*")
    .single();

  if (!result.error && result.data) {
    await safeLogFieldDiffs(client, result.data.user_id, "reimbursements", result.data.id, current.data, result.data);
    if (current.data.status !== "received" && result.data.status === "received") {
      await safeLogAction(client, {
        user_id: result.data.user_id,
        module: "reimbursements",
        record_id: result.data.id,
        action: "reimbursement_received",
        field_name: "status",
        old_value: current.data.status,
        new_value: result.data.status,
        metadata: { received_amount: result.data.received_amount },
      });
    }
  }

  return result;
}

export async function archiveReimbursement(client: AppSupabaseClient, id: string, userId: string, reason?: string) {
  return archiveRecord(client, "reimbursements", id, userId, reason);
}

export async function restoreReimbursement(client: AppSupabaseClient, id: string, userId: string) {
  return restoreArchivedRecord(client, "reimbursements", id, userId);
}

export async function renegotiateReimbursements(
  client: AppSupabaseClient,
  userId: string,
  reimbursements: ReimbursementRow[],
  values: ReimbursementRenegotiationValues,
) {
  if (reimbursements.length === 0) {
    return { error: { message: "Selecione ao menos um reembolso para renegociar." } };
  }

  const personIds = new Set(reimbursements.map((item) => item.person_id));
  if (personIds.size > 1) {
    return { error: { message: "A renegociação só pode ser feita com reembolsos da mesma pessoa." } };
  }

  const ineligible = reimbursements.find((item) => !isEligibleForRenegotiation(item));
  if (ineligible) {
    return { error: { message: "Selecione apenas reembolsos em aberto, parciais ou atrasados." } };
  }

  const alreadyRenegotiated = reimbursements.find(
    (item) => item.status === "renegotiated" || item.renegotiated_into_id,
  );
  if (alreadyRenegotiated) {
    return { error: { message: "Um ou mais reembolsos selecionados já foram renegociados. Revise o histórico antes de tentar novamente." } };
  }

  const expectedDate = values.expected_date?.trim();
  const description = values.description?.trim();
  if (!expectedDate || !description) {
    return { error: { message: "Informe a nova data prevista e a descrição da renegociação." } };
  }

  const openTotal = reimbursements.reduce((sum, item) => sum + getOpenAmount(item), 0);
  if (openTotal <= 0) {
    return { error: { message: "Os reembolsos selecionados não possuem saldo em aberto para renegociar." } };
  }

  const sourceIds = reimbursements.map((item) => item.id);
  const notes = buildRenegotiationNotes(reimbursements, values.notes);
  const primaryCategoryId = reimbursements.every((item) => item.category_id === reimbursements[0].category_id)
    ? reimbursements[0].category_id
    : null;

  const insertResult = await client
    .from("reimbursements")
    .insert({
      user_id: userId,
      person_id: reimbursements[0].person_id,
      category_id: primaryCategoryId,
      source_type: "reimbursement_renegotiation",
      source_id: null,
      credit_card_transaction_id: null,
      account_payable_id: null,
      income_source_id: null,
      credit_card_invoice_id: null,
      description,
      expected_amount: openTotal,
      received_amount: 0,
      status: "expected",
      expected_date: expectedDate,
      received_at: null,
      received_date: null,
      is_recurring: false,
      recurrence_frequency: null,
      recurrence_start_date: null,
      recurrence_end_date: null,
      recurrence_parent_id: null,
      recurrence_generated_until: null,
      renegotiation_source_ids: sourceIds,
      pix_reference: null,
      notes,
    })
    .select("*")
    .single();

  if (insertResult.error) {
    console.error("Erro técnico ao criar reembolso renegociado:", insertResult.error);
    return { error: { message: "Não foi possível criar o novo título consolidado." } };
  }

  const renegotiatedAt = new Date().toISOString();
  const updateResult = await client
    .from("reimbursements")
    .update({
      status: "renegotiated",
      renegotiated_into_id: insertResult.data.id,
      renegotiated_at: renegotiatedAt,
    })
    .eq("user_id", userId)
    .in("id", sourceIds);

  if (updateResult.error) {
    console.error("Erro técnico ao marcar reembolsos antigos como renegociados:", updateResult.error);
    await client.from("reimbursements").delete().eq("user_id", userId).eq("id", insertResult.data.id);
    return { error: { message: "O novo título foi criado, mas os títulos antigos não puderam ser marcados como renegociados. A criação foi desfeita." } };
  }

  await safeLogAction(client, {
    user_id: userId,
    module: "reimbursements",
    record_id: insertResult.data.id,
    action: "renegotiation",
    field_name: null,
    old_value: sourceIds,
    new_value: { new_reimbursement_id: insertResult.data.id, expected_amount: openTotal },
    metadata: { source_ids: sourceIds, count: sourceIds.length },
  });

  return { error: null, created: insertResult.data, count: sourceIds.length };
}

export async function applyBulkReimbursementReceipt(
  client: AppSupabaseClient,
  userId: string,
  reimbursements: ReimbursementRow[],
  values: ReimbursementBulkReceiptValues,
) {
  if (reimbursements.length === 0) {
    return { error: { message: "Selecione ao menos um reembolso para aplicar o pagamento." } };
  }

  const personIds = new Set(reimbursements.map((item) => item.person_id));
  if (personIds.size > 1) {
    return { error: { message: "O pagamento único só pode ser aplicado em reembolsos da mesma pessoa." } };
  }

  const invalid = reimbursements.find((item) => !isEligibleForBulkReceipt(item));
  if (invalid) {
    return { error: { message: "Selecione apenas reembolsos em aberto, parciais ou atrasados." } };
  }

  const amount = Number(values.amount || 0);
  const receivedDate = values.received_date?.trim();
  if (!Number.isFinite(amount) || amount <= 0 || !receivedDate) {
    return { error: { message: "Informe valor recebido e data de recebimento válidos." } };
  }

  const openTotal = roundCurrency(reimbursements.reduce((sum, item) => sum + getOpenAmount(item), 0));
  if (openTotal <= 0) {
    return { error: { message: "Os reembolsos selecionados não possuem saldo em aberto." } };
  }

  if (amount > openTotal) {
    return { error: { message: "O valor recebido não pode ser maior que o saldo em aberto selecionado." } };
  }

  const carryoverAmount = roundCurrency(openTotal - amount);
  const carryoverExpectedDate = getFifthBusinessDayOfNextMonth(receivedDate);
  const carryoverDescription = values.description?.trim();
  if (carryoverAmount > 0 && (!carryoverExpectedDate || !carryoverDescription)) {
    return { error: { message: "Não foi possível calcular o quinto dia útil do próximo mês para o saldo restante." } };
  }

  const sorted = [...reimbursements].sort((left, right) => {
    const leftDate = left.expected_date ?? "9999-12-31";
    const rightDate = right.expected_date ?? "9999-12-31";
    if (leftDate !== rightDate) return leftDate.localeCompare(rightDate);
    return left.created_at.localeCompare(right.created_at);
  });

  const entry = await createLinkedEntry(client, userId, {
    paymentType: "reimbursement_receipt",
    paymentId: sorted[0].id,
    title: `Pagamento único de reembolso - ${sorted.length} título(s)`,
    amount,
    date: receivedDate,
    defaultType: "reimbursement_received",
    personId: sorted[0].person_id,
    reimbursementId: sorted[0].id,
    notes: "Entrada vinculada a pagamento único de reembolsos.",
  }, {
    title: `Pagamento único de reembolso - ${sorted.length} título(s)`,
    amount: String(amount),
    date: receivedDate,
    type: "reimbursement_received",
    person_id: sorted[0].person_id,
    notes: buildBulkReceiptEntryNotes(sorted, values.method, values.notes),
  });

  if (entry.error || !entry.data) {
    return { error: { message: entry.error?.message ?? "Não foi possível registrar a entrada vinculada do pagamento." } };
  }

  let remainingPayment = amount;
  let receivedCount = 0;
  let carriedOverCount = 0;
  const sourceIds = sorted.map((item) => item.id);

  for (const reimbursement of sorted) {
    const openAmount = getOpenAmount(reimbursement);
    const appliedAmount = roundCurrency(Math.min(openAmount, remainingPayment));
    remainingPayment = roundCurrency(remainingPayment - appliedAmount);
    const nextReceivedAmount = roundCurrency(Number(reimbursement.received_amount || 0) + appliedAmount);
    const expectedAmount = Number(reimbursement.expected_amount || 0);
    const fullyReceived = nextReceivedAmount + Number(reimbursement.compensated_amount || 0) >= expectedAmount;
    const nextStatus = fullyReceived ? "received" : "carried_over";

    if (fullyReceived) receivedCount += 1;
    else carriedOverCount += 1;

    const updateResult = await client
      .from("reimbursements")
      .update({
        received_amount: nextReceivedAmount,
        received_date: appliedAmount > 0 ? receivedDate : reimbursement.received_date,
        received_at: appliedAmount > 0 ? `${receivedDate}T00:00:00.000Z` : reimbursement.received_at,
        status: nextStatus,
        income_source_id: reimbursement.income_source_id ?? entry.data.id,
        notes: buildBulkReceiptRowNotes(reimbursement.notes, appliedAmount, receivedDate, carryoverAmount > 0),
      })
      .eq("user_id", userId)
      .eq("id", reimbursement.id);

    if (updateResult.error) {
      console.error("Erro técnico ao aplicar pagamento único em reembolso:", updateResult.error);
      return { error: { message: "A entrada foi registrada, mas não foi possível atualizar todos os títulos selecionados." } };
    }
  }

  let createdCarryover: ReimbursementRow | null = null;
  if (carryoverAmount > 0) {
    const primaryCategoryId = sorted.every((item) => item.category_id === sorted[0].category_id)
      ? sorted[0].category_id
      : null;
    const insertResult = await client
      .from("reimbursements")
      .insert({
        user_id: userId,
        person_id: sorted[0].person_id,
        category_id: primaryCategoryId,
        source_type: "reimbursement_carryover",
        source_id: entry.data.id,
        credit_card_transaction_id: null,
        account_payable_id: null,
        income_source_id: null,
        credit_card_invoice_id: null,
        description: carryoverDescription,
        expected_amount: carryoverAmount,
        received_amount: 0,
        status: "expected",
        expected_date: carryoverExpectedDate,
        received_at: null,
        received_date: null,
        is_recurring: false,
        recurrence_frequency: null,
        recurrence_start_date: null,
        recurrence_end_date: null,
        recurrence_parent_id: null,
        recurrence_generated_until: null,
        renegotiation_source_ids: [],
        pix_reference: null,
        notes: buildCarryoverNotes(sorted, amount, receivedDate, values.notes),
      })
      .select("*")
      .single();

    if (insertResult.error) {
      console.error("Erro técnico ao criar título com saldo restante:", insertResult.error);
      return { error: { message: "O pagamento foi aplicado, mas não foi possível criar o novo título com o saldo restante." } };
    }

    createdCarryover = insertResult.data;
    await safeLogCreate(client, userId, "reimbursements", insertResult.data.id, insertResult.data, {
      source_type: "reimbursement_carryover",
      source_ids: sourceIds,
    });
  }

  await safeLogAction(client, {
    user_id: userId,
    module: "reimbursements",
    record_id: createdCarryover?.id ?? sorted[0].id,
    action: "bulk_reimbursement_receipt",
    field_name: null,
    old_value: { source_ids: sourceIds, open_total: openTotal },
    new_value: { received_amount: amount, carryover_amount: carryoverAmount, income_source_id: entry.data.id },
    metadata: {
      source_ids: sourceIds,
      count: sorted.length,
      received_count: receivedCount,
      carried_over_count: carriedOverCount,
      method: values.method,
    },
  });

  return {
    error: null,
    appliedTotal: amount,
    carryoverAmount,
    receivedCount,
    carriedOverCount,
    createdCarryover,
  };
}

export async function generateLinkedEntryFromReimbursement(
  client: AppSupabaseClient,
  userId: string,
  reimbursement: ReimbursementRow,
  values: ReimbursementGeneratedLinkValues,
) {
  if (
    reimbursement.account_payable_id ||
    reimbursement.credit_card_transaction_id ||
    reimbursement.credit_card_invoice_id
  ) {
    return { error: { message: "Este reembolso já possui vínculo. Edite o vínculo atual antes de gerar outro lançamento." } };
  }

  if (values.target === "account") {
    const amount = Number(values.amount || 0);

    if (!values.title.trim() || amount < 0 || !values.due_date) {
      return { error: { message: "Informe título, valor e vencimento válidos." } };
    }

    const insertResult = await client
      .from("accounts_payable")
      .insert({
        user_id: userId,
        category_id: reimbursement.category_id,
        person_id: reimbursement.person_id,
        title: values.title.trim(),
        description: values.description.trim() || null,
        amount,
        due_date: values.due_date,
        status: "pending",
        priority: "medium",
        risk_level: "medium",
        payment_method_planned: "unknown",
        can_delay: true,
        delay_risk: "medium",
        source_type: "reimbursement",
        source_id: reimbursement.id,
        reimbursement_id: reimbursement.id,
        notes: "Conta gerada a partir de reembolso.",
      })
      .select("id")
      .single();

    if (insertResult.error) {
      console.error("Erro técnico ao gerar conta vinculada ao reembolso:", insertResult.error);
      return { error: { message: "Não foi possível gerar a conta vinculada." } };
    }

    const updateResult = await client
      .from("reimbursements")
      .update({
        account_payable_id: insertResult.data.id,
        source_type: "account_payable",
        source_id: insertResult.data.id,
      })
      .eq("id", reimbursement.id);

    if (updateResult.error) {
      console.error("Erro técnico ao vincular conta ao reembolso:", updateResult.error);
      return { error: { message: "A conta foi criada, mas não foi possível vincular ao reembolso." } };
    }

    return { error: null };
  }

  const amount = Number(values.amount || 0);

  if (!values.credit_card_id || !values.description.trim() || amount < 0 || !values.transaction_date) {
    return { error: { message: "Informe cartão, descrição, valor e data válidos." } };
  }

  const invoiceResolution = await resolveInvoiceForFinancialTransaction(
    client,
    userId,
    values.credit_card_id,
    values.invoice_id,
    values.transaction_date,
  );
  if (invoiceResolution.error || !invoiceResolution.invoiceId) return { error: invoiceResolution.error };

  const existingLinkedTransaction = await client
    .from("credit_card_transactions")
    .select("id,invoice_id")
    .eq("user_id", userId)
    .eq("reimbursement_id", reimbursement.id)
    .maybeSingle();

  if (existingLinkedTransaction.error) {
    console.error("Erro técnico ao verificar lançamento já vinculado ao reembolso:", existingLinkedTransaction.error);
    return { error: { message: "Não foi possível verificar se este reembolso já possui lançamento vinculado." } };
  }

  if (existingLinkedTransaction.data) {
    return {
      error: {
        message: "Este reembolso já possui lançamento de fatura vinculado. Abra o lançamento existente antes de gerar outro.",
      },
    };
  }

  const insertResult = await client
    .from("credit_card_transactions")
    .insert({
      user_id: userId,
      credit_card_id: values.credit_card_id,
      invoice_id: invoiceResolution.invoiceId,
      category_id: reimbursement.category_id,
      person_id: reimbursement.person_id,
      description: values.description.trim(),
      amount,
      transaction_date: values.transaction_date,
      ownership_type: "third_party",
      is_reimbursable: true,
      reimbursement_status: toTransactionReimbursementStatus(reimbursement.status),
      reimbursement_id: reimbursement.id,
      notes: "Lançamento gerado a partir de reembolso.",
    })
    .select("*")
    .single();

  if (insertResult.error) {
    console.error("Erro técnico ao gerar lançamento de fatura vinculado ao reembolso:", insertResult.error);
    return { error: { message: "Não foi possível gerar o lançamento na fatura." } };
  }

  const transactionId = insertResult.data.id;
  const recalculateResult = await recalculateInvoiceTotal(client, userId, invoiceResolution.invoiceId);

  if (recalculateResult.error) {
    await rollbackGeneratedTransaction(client, userId, transactionId);
    return { error: { message: "O lançamento foi criado, mas o total da fatura não foi recalculado. A criação foi desfeita." } };
  }

  const visibilityResult = await client
    .from("credit_card_transactions")
    .select("id")
    .eq("user_id", userId)
    .eq("id", transactionId)
    .eq("invoice_id", invoiceResolution.invoiceId)
    .maybeSingle();

  if (visibilityResult.error || !visibilityResult.data) {
    console.error("Erro técnico ao confirmar visibilidade do lançamento na fatura:", visibilityResult.error);
    await rollbackGeneratedTransaction(client, userId, transactionId);
    await recalculateInvoiceTotal(client, userId, invoiceResolution.invoiceId);
    return { error: { message: "O lançamento foi criado, mas não apareceu na consulta da fatura. A criação foi desfeita." } };
  }

  const updateResult = await client
    .from("reimbursements")
    .update({
      credit_card_transaction_id: transactionId,
      credit_card_invoice_id: invoiceResolution.invoiceId,
      source_type: "credit_card_transaction",
      source_id: transactionId,
    })
    .eq("user_id", userId)
    .eq("id", reimbursement.id);

  if (updateResult.error) {
    console.error("Erro técnico ao vincular lançamento de fatura ao reembolso:", updateResult.error);
    await rollbackGeneratedTransaction(client, userId, transactionId);
    await recalculateInvoiceTotal(client, userId, invoiceResolution.invoiceId);
    return { error: { message: "O lançamento foi criado, mas não foi possível vincular ao reembolso. A criação foi desfeita." } };
  }

  return {
    error: null,
    transactionId,
    invoiceId: invoiceResolution.invoiceId,
    invoiceTotal: recalculateResult.totalAmount,
  };
}

export async function recalculateInvoiceTotal(client: AppSupabaseClient, userId: string, invoiceId: string) {
  const invoiceResult = await client
    .from("credit_card_invoices")
    .select("id,status,total_amount,pluggy_statement")
    .eq("user_id", userId)
    .eq("id", invoiceId)
    .is("archived_at", null)
    .single();

  if (invoiceResult.error || !invoiceResult.data) {
    console.error("Erro técnico ao buscar fatura para recalcular total:", invoiceResult.error);
    return { totalAmount: 0, error: invoiceResult.error ?? { message: "Fatura não encontrada." } };
  }

  if (invoiceResult.data.pluggy_statement) {
    return { totalAmount: Number(invoiceResult.data.total_amount), error: null, skipped: true };
  }

  if (invoiceResult.data.status === "paid") {
    return { totalAmount: 0, error: null, skipped: true };
  }

  const transactionsResult = await client
    .from("credit_card_transactions")
    .select("amount")
    .eq("user_id", userId)
    .eq("invoice_id", invoiceId)
    .is("archived_at", null);

  if (transactionsResult.error) {
    console.error("Erro técnico ao buscar lançamentos para recalcular fatura:", transactionsResult.error);
    return { totalAmount: 0, error: transactionsResult.error };
  }

  const totalAmount = (transactionsResult.data ?? []).reduce(
    (sum, transaction: Pick<CreditCardTransaction, "amount">) => sum + Number(transaction.amount || 0),
    0,
  );

  const updateResult = await client
    .from("credit_card_invoices")
    .update({ total_amount: totalAmount })
    .is("archived_at", null)
    .eq("user_id", userId)
    .eq("id", invoiceId);

  if (updateResult.error) {
    console.error("Erro técnico ao atualizar total recalculado da fatura:", updateResult.error);
    return { totalAmount, error: updateResult.error };
  }

  return { totalAmount, error: null };
}

export async function syncReimbursementFinancialLink(
  client: AppSupabaseClient,
  userId: string,
  reimbursement: ReimbursementRow,
  values: ReimbursementFormValues,
): Promise<FinancialLinkSyncResult> {
  const mode = values.financial_link_mode;

  if (mode === "none" || mode === "keep_current") {
    return { error: null, invoiceId: reimbursement.credit_card_invoice_id ?? null, transactionId: reimbursement.credit_card_transaction_id ?? null };
  }

  const currentTransaction = reimbursement.credit_card_transaction_id
    ? await getTransactionById(client, userId, reimbursement.credit_card_transaction_id)
    : { data: null, error: null };

  if (currentTransaction.error) {
    console.error("Erro técnico ao carregar lançamento atual do reembolso:", currentTransaction.error);
    return { error: { message: "Não foi possível carregar o lançamento atual do reembolso." }, invoiceId: null, transactionId: null };
  }

  if (mode === "remove_current") {
    return removeFinancialLink(client, userId, reimbursement, currentTransaction.data, values.financial_link_remove_mode);
  }

  if (mode === "create_invoice_transaction") {
    return createFinancialTransaction(client, userId, reimbursement, currentTransaction.data, values);
  }

  if (mode === "link_existing") {
    return linkExistingTransaction(client, userId, reimbursement, currentTransaction.data, values);
  }

  if (mode === "create_account") {
    return createFinancialAccount(client, userId, reimbursement, currentTransaction.data, values);
  }

  if (mode === "link_account") {
    return linkExistingAccount(client, userId, reimbursement, currentTransaction.data, values);
  }

    return { error: null, invoiceId: null, transactionId: null };
  }

async function rollbackGeneratedTransaction(client: AppSupabaseClient, userId: string, transactionId: string) {
  const rollback = await client.from("credit_card_transactions").delete().eq("user_id", userId).eq("id", transactionId);
  if (rollback.error) {
    console.error("Erro técnico ao desfazer lançamento gerado por reembolso:", rollback.error);
  }
}

export async function generateRecurringReimbursements(
  client: AppSupabaseClient,
  userId: string,
  reimbursement: ReimbursementRow,
  requestedOccurrences: number,
): Promise<GenerateRecurringReimbursementsResult> {
  const occurrences = Math.min(Math.max(Math.floor(requestedOccurrences), 1), 24);

  if (!reimbursement.is_recurring || reimbursement.recurrence_frequency !== "monthly") {
    return { created: 0, skipped: 0, error: { message: "Este reembolso não está configurado como recorrente." } };
  }

  const parentId = reimbursement.recurrence_parent_id ?? reimbursement.id;
  const baseDate = reimbursement.recurrence_start_date ?? reimbursement.expected_date;

  if (!baseDate) {
    return { created: 0, skipped: 0, error: { message: "Informe a data inicial da recorrência." } };
  }

  const candidateDates: string[] = [];
  let cursor = baseDate;

  for (let index = 0; index < occurrences; index += 1) {
    cursor = addMonths(cursor, 1);

    if (reimbursement.recurrence_end_date && cursor > reimbursement.recurrence_end_date) {
      break;
    }

    candidateDates.push(cursor);
  }

  if (candidateDates.length === 0) {
    return { created: 0, skipped: 0, error: { message: "Nenhuma ocorrência futura dentro do período da recorrência." } };
  }

  const existingResult = await client
    .from("reimbursements")
    .select("id,expected_date")
    .eq("user_id", userId)
    .eq("recurrence_parent_id", parentId)
    .in("expected_date", candidateDates);

  if (existingResult.error) {
    console.error("Erro técnico ao verificar reembolsos recorrentes existentes:", existingResult.error);
    return { created: 0, skipped: 0, error: { message: "Não foi possível verificar ocorrências existentes." } };
  }

  const existingDates = new Set((existingResult.data ?? []).map((item) => item.expected_date));
  const rows = candidateDates
    .filter((date) => !existingDates.has(date))
    .map((date) => ({
      user_id: userId,
      person_id: reimbursement.person_id,
      category_id: reimbursement.category_id,
      source_type: reimbursement.source_type,
      source_id: reimbursement.source_id,
      credit_card_transaction_id: reimbursement.credit_card_transaction_id,
      account_payable_id: reimbursement.account_payable_id,
      credit_card_invoice_id: reimbursement.credit_card_invoice_id,
      income_source_id: reimbursement.income_source_id,
      description: reimbursement.description,
      expected_amount: Number(reimbursement.expected_amount),
      received_amount: 0,
      expected_date: date,
      received_at: null,
      received_date: null,
      status: "expected",
      pix_reference: null,
      notes: reimbursement.notes,
      is_recurring: true,
      recurrence_frequency: "monthly",
      recurrence_start_date: reimbursement.recurrence_start_date ?? reimbursement.expected_date,
      recurrence_end_date: reimbursement.recurrence_end_date,
      recurrence_parent_id: parentId,
    }));

  let created = 0;

  if (rows.length > 0) {
    const insertResult = await client.from("reimbursements").insert(rows).select("id");

    if (insertResult.error) {
      console.error("Erro técnico ao gerar reembolsos recorrentes:", insertResult.error);
      return { created: 0, skipped: candidateDates.length - rows.length, error: { message: "Não foi possível gerar os próximos reembolsos." } };
    }

    created = insertResult.data?.length ?? rows.length;
  }

  const updateResult = await client
    .from("reimbursements")
    .update({ recurrence_generated_until: candidateDates[candidateDates.length - 1] })
    .eq("id", parentId);

  if (updateResult.error) {
    console.error("Erro técnico ao atualizar controle da recorrência de reembolso:", updateResult.error);
    return {
      created,
      skipped: candidateDates.length - rows.length,
      error: { message: "Os reembolsos foram gerados, mas o controle da recorrência não foi atualizado." },
    };
  }

  return { created, skipped: candidateDates.length - rows.length, error: null };
}

async function linkExistingTransaction(
  client: AppSupabaseClient,
  userId: string,
  reimbursement: ReimbursementRow,
  currentTransaction: CreditCardTransaction | null,
  values: ReimbursementFormValues,
): Promise<FinancialLinkSyncResult> {
  if (!values.financial_link_card_id || !values.financial_link_invoice_id || !values.financial_link_transaction_id) {
    return { error: { message: "Selecione cartão, fatura e lançamento para concluir o vínculo." }, invoiceId: null, transactionId: null };
  }

  const invoiceResult = await getInvoiceById(client, userId, values.financial_link_invoice_id);
  if (invoiceResult.error || !invoiceResult.data) {
    console.error("Erro técnico ao validar fatura para vínculo do reembolso:", invoiceResult.error);
    return { error: { message: "A fatura selecionada não foi encontrada ou está arquivada." }, invoiceId: null, transactionId: null };
  }

  if (invoiceResult.data.credit_card_id !== values.financial_link_card_id) {
    return { error: { message: "A fatura selecionada não pertence ao cartão informado." }, invoiceId: null, transactionId: null };
  }

  const transactionResult = await getTransactionById(client, userId, values.financial_link_transaction_id);
  if (transactionResult.error || !transactionResult.data) {
    console.error("Erro técnico ao validar lançamento para vínculo do reembolso:", transactionResult.error);
    return { error: { message: "O lançamento selecionado não foi encontrado ou está arquivado." }, invoiceId: null, transactionId: null };
  }

  const selectedTransaction = transactionResult.data;
  if (selectedTransaction.credit_card_id !== values.financial_link_card_id) {
    return { error: { message: "O lançamento selecionado não pertence ao cartão informado." }, invoiceId: null, transactionId: null };
  }

  if (selectedTransaction.reimbursement_id && selectedTransaction.reimbursement_id !== reimbursement.id) {
    if (!values.financial_link_allow_reuse) {
      return { error: { message: "Este lançamento já está vinculado a outro reembolso. Confirme a substituição para continuar." }, invoiceId: null, transactionId: null };
    }

    const previousReimbursementResult = await client
      .from("reimbursements")
      .select("*")
      .eq("user_id", userId)
      .eq("id", selectedTransaction.reimbursement_id)
      .single();

    if (previousReimbursementResult.error || !previousReimbursementResult.data) {
      console.error("Erro técnico ao carregar reembolso anterior do lançamento:", previousReimbursementResult.error);
      return { error: { message: "Não foi possível preparar a substituição do vínculo anterior." }, invoiceId: null, transactionId: null };
    }

    const previousClear = await clearReimbursementCardLink(client, userId, previousReimbursementResult.data);
    if (previousClear.error) return previousClear;
  }

  if (currentTransaction && currentTransaction.id !== selectedTransaction.id) {
    const detachCurrent = await detachTransactionFromReimbursement(client, userId, currentTransaction.id);
    if (detachCurrent.error) return detachCurrent;
  }

  const previousInvoiceId = selectedTransaction.invoice_id;
  const updateTransaction = await client
    .from("credit_card_transactions")
    .update({
      credit_card_id: values.financial_link_card_id,
      invoice_id: values.financial_link_invoice_id,
      reimbursement_id: reimbursement.id,
      is_reimbursable: true,
      reimbursement_status: toTransactionReimbursementStatus(reimbursement.status),
    })
    .eq("user_id", userId)
    .eq("id", selectedTransaction.id);

  if (updateTransaction.error) {
    console.error("Erro técnico ao atualizar lançamento vinculado ao reembolso:", updateTransaction.error);
    return { error: { message: "Não foi possível vincular o lançamento selecionado ao reembolso." }, invoiceId: null, transactionId: null };
  }

  const updateReimbursement = await client
    .from("reimbursements")
    .update({
      credit_card_transaction_id: selectedTransaction.id,
      credit_card_invoice_id: values.financial_link_invoice_id,
      source_type: "credit_card_transaction",
      source_id: selectedTransaction.id,
      account_payable_id: null,
      income_source_id: null,
    })
    .eq("user_id", userId)
    .eq("id", reimbursement.id);

  if (updateReimbursement.error) {
    console.error("Erro técnico ao salvar vínculo do reembolso com lançamento existente:", updateReimbursement.error);
    return { error: { message: "O lançamento foi preparado, mas o reembolso não pôde ser atualizado." }, invoiceId: null, transactionId: null };
  }

  const invoiceIdsToRecalculate = new Set<string>();
  if (previousInvoiceId) invoiceIdsToRecalculate.add(previousInvoiceId);
  if (values.financial_link_invoice_id) invoiceIdsToRecalculate.add(values.financial_link_invoice_id);

  for (const invoiceId of invoiceIdsToRecalculate) {
    const recalculate = await recalculateInvoiceTotal(client, userId, invoiceId);
    if (recalculate.error) {
      return { error: { message: "O vínculo foi salvo, mas não foi possível recalcular o total da fatura." }, invoiceId: null, transactionId: null };
    }
  }

  return { error: null, invoiceId: values.financial_link_invoice_id, transactionId: selectedTransaction.id };
}

async function linkExistingAccount(
  client: AppSupabaseClient,
  userId: string,
  reimbursement: ReimbursementRow,
  currentTransaction: CreditCardTransaction | null,
  values: ReimbursementFormValues,
): Promise<FinancialLinkSyncResult> {
  if (!values.financial_link_account_id) {
    return { error: { message: "Selecione a conta existente para concluir o vínculo." }, invoiceId: null, transactionId: null };
  }

  const accountResult = await client
    .from("accounts_payable")
    .select("*")
    .eq("user_id", userId)
    .eq("id", values.financial_link_account_id)
    .is("archived_at", null)
    .single();

  if (accountResult.error || !accountResult.data) {
    console.error("Erro técnico ao carregar conta para vínculo do reembolso:", accountResult.error);
    return { error: { message: "A conta selecionada não foi encontrada ou está arquivada." }, invoiceId: null, transactionId: null };
  }

  if (accountResult.data.reimbursement_id && accountResult.data.reimbursement_id !== reimbursement.id) {
    return { error: { message: "Esta conta já está vinculada a outro reembolso." }, invoiceId: null, transactionId: null };
  }

  if (currentTransaction) {
    const detachCurrent = await detachTransactionFromReimbursement(client, userId, currentTransaction.id);
    if (detachCurrent.error) return detachCurrent;
    if (currentTransaction.invoice_id) await recalculateInvoiceTotal(client, userId, currentTransaction.invoice_id);
  }

  const updateAccount = await client
    .from("accounts_payable")
    .update({
      reimbursement_id: reimbursement.id,
      source_type: "reimbursement",
      source_id: reimbursement.id,
      linked_module: "reimbursements",
      linked_record_id: reimbursement.id,
    })
    .eq("user_id", userId)
    .eq("id", accountResult.data.id)
    .select("id")
    .single();

  if (updateAccount.error) {
    console.error("Erro técnico ao preparar conta vinculada ao reembolso:", updateAccount.error);
    return { error: { message: "Não foi possível preparar a conta selecionada para este reembolso." }, invoiceId: null, transactionId: null };
  }

  const updateReimbursement = await client
    .from("reimbursements")
    .update({
      account_payable_id: accountResult.data.id,
      source_type: "account_payable",
      source_id: accountResult.data.id,
      credit_card_transaction_id: null,
      credit_card_invoice_id: null,
      income_source_id: null,
    })
    .eq("user_id", userId)
    .eq("id", reimbursement.id);

  if (updateReimbursement.error) {
    console.error("Erro técnico ao vincular conta existente ao reembolso:", updateReimbursement.error);
    return { error: { message: "A conta foi preparada, mas não foi possível vincular ao reembolso." }, invoiceId: null, transactionId: null };
  }

  await logFinancialLinkUpdated(client, userId, "accounts_payable", accountResult.data.id, "reimbursements", reimbursement.id, {
    source_type: "reimbursement",
    reimbursement_id: reimbursement.id,
  });

  return { error: null, invoiceId: null, transactionId: null };
}

async function createFinancialAccount(
  client: AppSupabaseClient,
  userId: string,
  reimbursement: ReimbursementRow,
  currentTransaction: CreditCardTransaction | null,
  values: ReimbursementFormValues,
): Promise<FinancialLinkSyncResult> {
  if (reimbursement.account_payable_id) {
    return { error: { message: "Este reembolso já possui conta vinculada. Edite ou remova o vínculo atual antes de criar outra." }, invoiceId: null, transactionId: null };
  }

  if (!values.financial_link_new_description.trim() || Number(values.financial_link_new_amount || 0) < 0 || !values.financial_link_new_date) {
    return { error: { message: "Informe descrição, valor e data válidos para criar a conta." }, invoiceId: null, transactionId: null };
  }

  if (currentTransaction) {
    const detachCurrent = await detachTransactionFromReimbursement(client, userId, currentTransaction.id);
    if (detachCurrent.error) return detachCurrent;
    if (currentTransaction.invoice_id) await recalculateInvoiceTotal(client, userId, currentTransaction.invoice_id);
  }

  const status = values.financial_link_new_status === "paid" ? "paid" : "pending";
  const insertResult = await client
    .from("accounts_payable")
    .insert({
      user_id: userId,
      category_id: values.financial_link_new_category_id || reimbursement.category_id || null,
      person_id: reimbursement.person_id,
      title: values.financial_link_new_description.trim(),
      description: "Conta gerada a partir de reembolso.",
      amount: Number(values.financial_link_new_amount || 0),
      due_date: values.financial_link_new_date,
      status,
      priority: "medium",
      risk_level: "medium",
      paid_at: status === "paid" ? `${values.financial_link_new_date}T00:00:00.000Z` : null,
      payment_method_planned: values.financial_link_new_payment_method || "pix",
      can_delay: true,
      delay_risk: "medium",
      source_type: "reimbursement",
      source_id: reimbursement.id,
      linked_module: "reimbursements",
      linked_record_id: reimbursement.id,
      reimbursement_id: reimbursement.id,
      is_generated: true,
      notes: "Conta criada automaticamente pela origem financeira do reembolso.",
    })
    .select("*")
    .single();

  if (insertResult.error) {
    console.error("Erro técnico ao criar conta vinculada ao reembolso:", insertResult.error);
    return { error: { message: "Não foi possível criar a conta vinculada ao reembolso." }, invoiceId: null, transactionId: null };
  }

  await safeLogCreate(client, userId, "accounts_payable", insertResult.data.id, insertResult.data, {
    source_type: "reimbursement",
    reimbursement_id: reimbursement.id,
  });
  await logFinancialLinkCreated(client, userId, "accounts_payable", insertResult.data.id, "reimbursements", reimbursement.id, {
    source_type: "reimbursement",
    reimbursement_id: reimbursement.id,
  });

  const updateReimbursement = await client
    .from("reimbursements")
    .update({
      account_payable_id: insertResult.data.id,
      source_type: "account_payable",
      source_id: insertResult.data.id,
      credit_card_transaction_id: null,
      credit_card_invoice_id: null,
      income_source_id: null,
    })
    .eq("user_id", userId)
    .eq("id", reimbursement.id);

  if (updateReimbursement.error) {
    console.error("Erro técnico ao vincular nova conta ao reembolso:", updateReimbursement.error);
    return { error: { message: "A conta foi criada, mas não foi possível vincular ao reembolso." }, invoiceId: null, transactionId: null };
  }

  return { error: null, invoiceId: null, transactionId: null };
}

async function createFinancialTransaction(
  client: AppSupabaseClient,
  userId: string,
  reimbursement: ReimbursementRow,
  currentTransaction: CreditCardTransaction | null,
  values: ReimbursementFormValues,
): Promise<FinancialLinkSyncResult> {
  if (currentTransaction) {
    return { error: { message: "Este reembolso já possui lançamento vinculado. Remova ou ajuste o vínculo atual antes de criar outro." }, invoiceId: null, transactionId: null };
  }

  if (
    !values.financial_link_card_id ||
    !values.financial_link_new_description.trim() ||
    Number(values.financial_link_new_amount || 0) < 0 ||
    !values.financial_link_new_date
  ) {
    return { error: { message: "Informe cartão, descrição, valor e data válidos para criar o lançamento." }, invoiceId: null, transactionId: null };
  }

  const invoiceResolution = await resolveInvoiceForFinancialTransaction(
    client,
    userId,
    values.financial_link_card_id,
    values.financial_link_invoice_id,
    values.financial_link_new_date,
  );
  if (invoiceResolution.error || !invoiceResolution.invoiceId) {
    return { error: invoiceResolution.error ?? { message: "Não foi possível definir a fatura do lançamento." }, invoiceId: null, transactionId: null };
  }

  const insertResult = await client
    .from("credit_card_transactions")
    .insert({
      user_id: userId,
      credit_card_id: values.financial_link_card_id,
      invoice_id: invoiceResolution.invoiceId,
      category_id: values.financial_link_new_category_id || reimbursement.category_id || null,
      person_id: reimbursement.person_id,
      description: values.financial_link_new_description.trim(),
      amount: Number(values.financial_link_new_amount || 0),
      transaction_date: values.financial_link_new_date,
      ownership_type: "third_party",
      is_reimbursable: true,
      reimbursement_status: toTransactionReimbursementStatus(reimbursement.status),
      reimbursement_id: reimbursement.id,
      notes: "Lançamento gerado a partir de reembolso.",
    })
    .select("*")
    .single();

  if (insertResult.error) {
    console.error("Erro técnico ao criar lançamento da fatura para o reembolso:", insertResult.error);
    return { error: { message: "Não foi possível criar o lançamento na fatura selecionada." }, invoiceId: null, transactionId: null };
  }

  const updateReimbursement = await client
    .from("reimbursements")
    .update({
      credit_card_transaction_id: insertResult.data.id,
      credit_card_invoice_id: invoiceResolution.invoiceId,
      source_type: "credit_card_transaction",
      source_id: insertResult.data.id,
      account_payable_id: null,
      income_source_id: null,
    })
    .eq("user_id", userId)
    .eq("id", reimbursement.id);

  if (updateReimbursement.error) {
    console.error("Erro técnico ao vincular novo lançamento ao reembolso:", updateReimbursement.error);
    await rollbackGeneratedTransaction(client, userId, insertResult.data.id);
    await recalculateInvoiceTotal(client, userId, invoiceResolution.invoiceId);
    return { error: { message: "O lançamento foi criado, mas não foi possível concluir o vínculo com o reembolso." }, invoiceId: null, transactionId: null };
  }

  const recalculate = await recalculateInvoiceTotal(client, userId, invoiceResolution.invoiceId);
  if (recalculate.error) {
    return { error: { message: "O lançamento foi criado, mas o total da fatura não pôde ser recalculado." }, invoiceId: null, transactionId: null };
  }

  return { error: null, invoiceId: invoiceResolution.invoiceId, transactionId: insertResult.data.id };
}

async function resolveInvoiceForFinancialTransaction(
  client: AppSupabaseClient,
  userId: string,
  creditCardId: string,
  invoiceId: string,
  transactionDate: string,
): Promise<{ invoiceId: string | null; error: { message: string } | null }> {
  if (invoiceId) {
    const invoiceResult = await getInvoiceById(client, userId, invoiceId);
    if (invoiceResult.error || !invoiceResult.data) {
      console.error("Erro técnico ao validar fatura do reembolso:", invoiceResult.error);
      return { invoiceId: null, error: { message: "A fatura selecionada não foi encontrada ou está arquivada." } };
    }

    if (invoiceResult.data.credit_card_id !== creditCardId) {
      return { invoiceId: null, error: { message: "A fatura selecionada não pertence ao cartão informado." } };
    }

    return { invoiceId: invoiceResult.data.id, error: null };
  }

  const automaticInvoice = await findOrCreateInvoiceForTransactionDate(client, userId, creditCardId, transactionDate);
  if (automaticInvoice.error || !automaticInvoice.invoice) {
    return {
      invoiceId: null,
      error: automaticInvoice.error ?? { message: "Não foi possível criar ou encontrar a fatura correta para este lançamento." },
    };
  }

  return { invoiceId: automaticInvoice.invoice.id, error: null };
}

async function removeFinancialLink(
  client: AppSupabaseClient,
  userId: string,
  reimbursement: ReimbursementRow,
  currentTransaction: CreditCardTransaction | null,
  removeMode: ReimbursementFormValues["financial_link_remove_mode"],
): Promise<FinancialLinkSyncResult> {
  if (!currentTransaction) {
    return clearReimbursementCardLink(client, userId, reimbursement);
  }

  const previousInvoiceId = currentTransaction.invoice_id;
  const detachResult = await detachTransactionFromReimbursement(client, userId, currentTransaction.id);
  if (detachResult.error) return detachResult;

  if (removeMode === "archive_transaction") {
    const archiveResult = await archiveRecord(
      client,
      "credit_card_transactions",
      currentTransaction.id,
      userId,
      "Lançamento arquivado ao remover vínculo do reembolso.",
    );

    if (archiveResult.error) {
      console.error("Erro técnico ao arquivar lançamento removido do reembolso:", archiveResult.error);
      return { error: { message: "O vínculo foi removido, mas não foi possível arquivar o lançamento vinculado." }, invoiceId: null, transactionId: null };
    }
  }

  const clearReimbursement = await clearReimbursementCardLink(client, userId, reimbursement);
  if (clearReimbursement.error) return clearReimbursement;

  if (previousInvoiceId) {
    const recalculate = await recalculateInvoiceTotal(client, userId, previousInvoiceId);
    if (recalculate.error) {
      return { error: { message: "O vínculo foi removido, mas não foi possível recalcular o total da fatura." }, invoiceId: null, transactionId: null };
    }
  }

  return { error: null, invoiceId: null, transactionId: null };
}

async function clearReimbursementCardLink(
  client: AppSupabaseClient,
  userId: string,
  reimbursement: ReimbursementRow,
): Promise<FinancialLinkSyncResult> {
  const updateResult = await client
    .from("reimbursements")
    .update({
      credit_card_transaction_id: null,
      credit_card_invoice_id: null,
      ...buildNonCardSourcePayload(reimbursement.account_payable_id, reimbursement.income_source_id),
    })
    .eq("user_id", userId)
    .eq("id", reimbursement.id);

  if (updateResult.error) {
    console.error("Erro técnico ao limpar vínculo financeiro do reembolso:", updateResult.error);
    return { error: { message: "Não foi possível remover o vínculo atual do reembolso." }, invoiceId: null, transactionId: null };
  }

  return { error: null, invoiceId: null, transactionId: null };
}

async function detachTransactionFromReimbursement(
  client: AppSupabaseClient,
  userId: string,
  transactionId: string,
): Promise<FinancialLinkSyncResult> {
  const updateResult = await client
    .from("credit_card_transactions")
    .update({
      reimbursement_id: null,
      is_reimbursable: false,
      reimbursement_status: "not_applicable",
    })
    .eq("user_id", userId)
    .eq("id", transactionId);

  if (updateResult.error) {
    console.error("Erro técnico ao remover vínculo do lançamento com reembolso:", updateResult.error);
    return { error: { message: "Não foi possível atualizar o lançamento vinculado ao reembolso." }, invoiceId: null, transactionId: null };
  }

  return { error: null, invoiceId: null, transactionId: null };
}

async function getInvoiceById(client: AppSupabaseClient, userId: string, invoiceId: string) {
  return client
    .from("credit_card_invoices")
    .select("id,credit_card_id,reference_month,due_date,status,total_amount")
    .eq("user_id", userId)
    .eq("id", invoiceId)
    .is("archived_at", null)
    .neq("status", "cancelled")
    .single();
}

async function getTransactionById(client: AppSupabaseClient, userId: string, transactionId: string) {
  return client
    .from("credit_card_transactions")
    .select("*")
    .eq("user_id", userId)
    .eq("id", transactionId)
    .is("archived_at", null)
    .single();
}

function buildNonCardSourcePayload(accountPayableId: string | null, incomeSourceId: string | null) {
  if (accountPayableId) {
    return { source_type: "account_payable", source_id: accountPayableId };
  }

  if (incomeSourceId) {
    return { source_type: "income_source", source_id: incomeSourceId };
  }

  return { source_type: "manual", source_id: null };
}

function toPayload(
  userId: string | undefined,
  values: ReimbursementFormValues,
  current?: ReimbursementRow,
): Partial<ReimbursementRow> {
  const linkedTransactionId =
    values.financial_link_mode === "create_invoice_transaction" ||
    values.financial_link_mode === "remove_current" ||
    values.financial_link_mode === "create_account" ||
    values.financial_link_mode === "link_account"
      ? null
      : values.credit_card_transaction_id || null;
  const linkedAccountId =
    values.financial_link_mode === "link_account"
      ? values.financial_link_account_id || null
      : values.financial_link_mode === "create_account" || values.financial_link_mode === "link_existing" || values.financial_link_mode === "create_invoice_transaction"
        ? null
        : values.account_payable_id || null;
  const linkedIncomeId = values.income_source_id || null;
  const sourcePayload = current?.reimbursement_group_id && values.financial_link_mode === "none"
    ? { source_type: current.source_type, source_id: current.source_id }
    : linkedTransactionId
    ? { source_type: "credit_card_transaction", source_id: linkedTransactionId }
    : buildNonCardSourcePayload(linkedAccountId, linkedIncomeId);

  return {
    ...(userId ? { user_id: userId } : {}),
    person_id: values.person_id,
    category_id: values.category_id || null,
    credit_card_transaction_id: linkedTransactionId,
    credit_card_invoice_id: linkedTransactionId
      ? values.financial_link_invoice_id || current?.credit_card_invoice_id || values.credit_card_invoice_id || null
      : null,
    account_payable_id: linkedAccountId,
    income_source_id: linkedIncomeId,
    description: values.description.trim() || null,
    expected_amount: Number(values.expected_amount || 0),
    received_amount: Number(values.received_amount || 0),
    expected_date: values.expected_date || null,
    received_date: values.received_date || null,
    received_at: values.received_date ? `${values.received_date}T00:00:00.000Z` : null,
    late_interest_enabled: values.late_interest_enabled,
    late_interest_rate: values.late_interest_enabled ? Number(values.late_interest_rate || 0) : 0,
    late_interest_frequency: values.late_interest_frequency,
    late_fee_amount: values.late_interest_enabled ? Number(values.late_fee_amount || 0) : 0,
    interest_start_date: values.late_interest_enabled ? values.interest_start_date || null : null,
    status: values.status,
    ...sourcePayload,
    is_recurring: values.is_recurring,
    recurrence_frequency: values.is_recurring ? "monthly" : null,
    recurrence_start_date: values.is_recurring ? values.recurrence_start_date || values.expected_date || null : null,
    recurrence_end_date: values.is_recurring && values.recurrence_end_date ? values.recurrence_end_date : null,
    notes: values.notes.trim() || null,
  };
}

function isEligibleForRenegotiation(reimbursement: ReimbursementRow) {
  return ["expected", "partial", "late"].includes(reimbursement.status) && getOpenAmount(reimbursement) > 0;
}

function isEligibleForBulkReceipt(reimbursement: ReimbursementRow) {
  return ["expected", "partial", "late", "overdue"].includes(reimbursement.status) && getOpenAmount(reimbursement) > 0;
}

function getOpenAmount(reimbursement: ReimbursementRow) {
  return calculateReimbursementInterest(reimbursement).totalOpen;
}

function roundCurrency(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function buildRenegotiationNotes(reimbursements: ReimbursementRow[], notes: string) {
  const lines = reimbursements.map((item) => {
    const label = item.description?.trim() || "Sem descrição";
    return `- ${label} (${item.expected_date ?? "sem data"}) · em aberto ${getOpenAmount(item).toFixed(2)}`;
  });

  return [
    notes.trim() || null,
    "Renegociação originada dos títulos:",
    ...lines,
  ]
    .filter(Boolean)
    .join("\n");
}

function buildBulkReceiptEntryNotes(reimbursements: ReimbursementRow[], method: string, notes: string) {
  const lines = reimbursements.map((item) => {
    const label = item.description?.trim() || "Sem descrição";
    return `- ${label} (${item.expected_date ?? "sem data"}) · em aberto ${getOpenAmount(item).toFixed(2)}`;
  });

  return [
    "Entrada vinculada a pagamento único de reembolsos. Não é renda livre.",
    `Forma de recebimento: ${method}`,
    notes.trim() || null,
    "Títulos abatidos:",
    ...lines,
  ]
    .filter(Boolean)
    .join("\n");
}

function buildBulkReceiptRowNotes(existingNotes: string | null, appliedAmount: number, receivedDate: string, hasCarryover: boolean) {
  return [
    existingNotes?.trim() || null,
    `Baixa por pagamento único em ${receivedDate}: ${appliedAmount.toFixed(2)}.`,
    hasCarryover ? "Saldo remanescente transferido para novo título." : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function buildCarryoverNotes(
  reimbursements: ReimbursementRow[],
  receivedAmount: number,
  receivedDate: string,
  notes: string,
) {
  const lines = reimbursements.map((item) => {
    const label = item.description?.trim() || "Sem descrição";
    return `- ${label} (${item.expected_date ?? "sem data"}) · esperado ${Number(item.expected_amount || 0).toFixed(2)} · recebido antes ${Number(item.received_amount || 0).toFixed(2)}`;
  });

  return [
    "Saldo remanescente criado após pagamento único de reembolsos.",
    `Pagamento recebido em ${receivedDate}: ${receivedAmount.toFixed(2)}.`,
    notes.trim() || null,
    "Títulos originais:",
    ...lines,
  ]
    .filter(Boolean)
    .join("\n");
}

function toTransactionReimbursementStatus(status: string) {
  if (status === "received") return "received";
  if (status === "partial") return "partial";
  return "pending";
}

function addMonths(date: string, months: number) {
  const [year, month, day] = date.split("-").map(Number);
  const nextDate = new Date(year, month - 1 + months, 1);
  const lastDay = new Date(nextDate.getFullYear(), nextDate.getMonth() + 1, 0).getDate();
  nextDate.setDate(Math.min(day, lastDay));

  return toDateInputValue(nextDate);
}

function toDateInputValue(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
