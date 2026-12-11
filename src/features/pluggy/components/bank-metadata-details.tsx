import type { BankMetadata } from "../bank-metadata";

function bankLabel(party: NonNullable<BankMetadata["payer"]>) {
  return [party.institution, party.routingNumber ? `Código ${party.routingNumber}` : null,
    party.routingNumberISPB ? `ISPB ${party.routingNumberISPB}` : null].filter(Boolean).join(" · ");
}

function Participant({ label, party }: { label: string; party: BankMetadata["payer"] }) {
  return <div className="rounded-lg border border-ink-950/10 p-3">
    <h4 className="font-semibold">{label}</h4>
    {party ? <dl className="mt-2 space-y-1 break-words">
      <div><dt className="sr-only">Nome</dt><dd>{party.name ?? "Nome não informado na origem"}</dd></div>
      {bankLabel(party) && <div><dt className="sr-only">Instituição financeira</dt><dd>{bankLabel(party)}</dd></div>}
      {party.documentMasked && <div><dt className="inline">{party.documentType ?? "Documento"} </dt><dd className="inline">{party.documentMasked}</dd></div>}
      {party.branchMasked && <div><dt className="inline">Agência </dt><dd className="inline">{party.branchMasked}</dd></div>}
      {party.accountMasked && <div><dt className="inline">Conta </dt><dd className="inline">{party.accountMasked}</dd></div>}
    </dl> : <p className="mt-2 text-ink-600">Dados ausentes na origem consultada.</p>}
  </div>;
}

export function BankMetadataDetails({ data }: { data?: BankMetadata }) {
  if (!data) return <p className="text-ink-600">Metadados indisponíveis nesta versão do registro.</p>;
  const details = [
    ["Descrição original", data.originalDescription],
    ["Modalidade", data.paymentMethod],
    ["Operação informada", data.operationType],
    ["Informação complementar", data.operationDetails],
    ["Identificador do pagamento", data.referenceNumber],
    ["Referência do destinatário", data.receiverReferenceId],
    ["Identificador da instituição", data.providerId],
    ["Código da transação", data.providerCode],
    ["Motivo informado", data.reason],
    ["Saldo após a movimentação", data.balanceAfter],
    ["Valor na moeda da conta", data.amountInAccountCurrency],
    ["Ordem no dia", data.order],
    ["Cartão", data.card?.numberMasked],
    ["Data da compra", data.card?.purchaseDate],
    ["Valor total da compra", data.card?.totalPurchaseAmount],
    ["Data do lançamento na fatura", data.card?.billPostDate],
    ["Data e hora da operação", data.card?.transactionDateTime],
    ["Tipo de pagamento do cartão", data.card?.paymentType],
    ["Tipo de tarifa", data.card?.feeType],
    ["Valor base do boleto", data.boleto?.baseAmount],
    ["Desconto do boleto", data.boleto?.discountAmount],
    ["Juros do boleto", data.boleto?.interestAmount],
    ["Registrada pelo Pluggy em", data.sourceCreatedAt],
    ["Atualizada pelo Pluggy em", data.sourceUpdatedAt],
  ].filter(([, value]) => value != null);
  return <section aria-label="Dados bancários da origem" className="space-y-3">
    <h3 className="font-semibold">Dados bancários da origem</h3>
    {data.paymentCoverage === "absent" && <p className="text-ink-600">O Pluggy não forneceu dados de pagamento.</p>}
    {data.paymentCoverage === "empty" && <p className="text-ink-600">O Pluggy enviou a estrutura de pagamento vazia.</p>}
    {data.recovered && <p className="text-ink-600">A prévia inclui metadados recuperados do histórico desta movimentação.</p>}
    {data.paymentCoverage !== "absent" && <div className="grid gap-3 sm:grid-cols-2">
      <Participant label="Remetente" party={data.payer} />
      <Participant label="Destinatário" party={data.receiver} />
    </div>}
    {details.length > 0 && <dl className="grid gap-x-5 gap-y-2 sm:grid-cols-2">
      {details.map(([label, value]) => <div key={label} className="break-words">
        <dt className="text-xs text-ink-600">{label}</dt><dd>{typeof value === "number" ? value.toLocaleString("pt-BR") : value}</dd>
      </div>)}
    </dl>}
  </section>;
}
