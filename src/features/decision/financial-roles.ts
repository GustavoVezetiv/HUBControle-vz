// Shared by operational projections and historical reports.
export function isRealIncome(row: { inflow_kind?: unknown; source_type?: unknown; linked_reimbursement_id?: unknown }) {
  return row.inflow_kind === "real_income" && !row.linked_reimbursement_id &&
    !["own_transfer", "transfer", "investment_redemption"].includes(String(row.source_type ?? ""));
}
export function isIndependentAccount(row: {
  paid_with_credit_card?: unknown; credit_card_transaction_id?: unknown;
  credit_card_invoice_id?: unknown; source_type?: unknown;
}) {
  return !row.paid_with_credit_card && !row.credit_card_transaction_id && !row.credit_card_invoice_id &&
    !["own_transfer", "transfer", "invoice_payment", "investment"].includes(String(row.source_type ?? ""));
}
