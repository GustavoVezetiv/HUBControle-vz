export const reportLabels: Record<string, string> = {
  realized: "Realizado", expected: "Previsto", pending: "Pendente", planned: "Planejado", reference: "Referência",
  personal: "Pessoal", family: "Familiar", third_party: "Terceiro", shared: "Compartilhado", unknown: "A identificar",
  credit_physical: "Crédito físico", credit_digital: "Crédito digital", credit_additional: "Crédito adicional",
  debit_digital: "Débito digital", debit_physical: "Débito físico",
  POSTED: "Liquidado", PENDING: "Em processamento", paid: "Pago", received: "Recebido", active: "Ativo",
  partial: "Parcial", overdue: "Atrasado", cancelled: "Cancelado", open: "Aberto", closed: "Fechado",
  category: "Categoria", merchant: "Estabelecimento", person: "Pessoa", card: "Cartão", bank: "Instituição", month: "Tempo",
  manual: "Manual", pluggy: "Meu Pluggy", organizze: "Organizze",
};
export const displayReportValue = (value: string) => reportLabels[value] ?? value;
export const reportMetricLabels = {
  realIncome: "Receita real", personal: "Consumo pessoal confirmado", thirdParty: "Despesas de terceiros e família",
  shared: "Despesas compartilhadas", receipts: "Reembolsos recebidos", pendingReimbursements: "Reembolsos pendentes",
  netCash: "Saldo líquido de caixa", cashIn: "Entradas de caixa", cashOut: "Saídas de caixa", recurring: "Gastos recorrentes",
  variable: "Gastos variáveis", average: "Ticket médio", purchases: "Quantidade de compras",
  savingsRate: "Taxa de economia sobre consumo confirmado", unclassified: "Despesas com titularidade pendente", planned: "Compras planejadas",
} as const;
