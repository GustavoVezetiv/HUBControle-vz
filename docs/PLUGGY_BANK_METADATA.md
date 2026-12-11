# Metadados bancários do Meu Pluggy

O coletor preserva o JSON de transações do `GET /v2/transactions` no backup privado
`hub-import-backups`. A Caixa de Entrada mantém a primeira versão em
`import_rows.raw_data.raw` e a revisão da origem em `mapped_data.latest_raw`. A
evidência usada para um vínculo existente também pode constar de `mapped_data.linked_raw`.
Antes desta mudança, a prévia usava a presença de `paymentData` para gerar um alerta.
A interface e o MCP recebiam o alerta sem receber os participantes. A agregação
dos backups usava a última revisão completa de cada transação para todos os campos.

## Dados consultáveis

- Remetente e destinatário, nomes, documentos mascarados, códigos de instituição,
  agência e conta mascaradas. O Hub consulta uma lista de instituições frequentes
  por ISPB ou código bancário e conserva o código quando o nome não é conhecido.
- Modalidade, descrição original, informações da operação, motivo, referência
  do pagamento e do destinatário, identificador da instituição e código de origem.
- Valor na moeda da conta, saldo após a operação, ordem no dia, datas do provedor,
  detalhes de cartão e componentes do boleto. A linha digitável fica no backup privado.

Os quatro estados de `bankMetadata.paymentCoverage` distinguem ausência, estrutura
vazia, metadados sem participantes e dados de um ou dois participantes
(`absent`, `empty`, `payment_only`, `one_party`, `both_parties`). Um participante
pode vir apenas com documento ou códigos. A presença de `paymentData` não confirma
PIX, titularidade, receita ou reembolso. A cobertura depende da instituição e
do que ela compartilha com o Pluggy.

O histórico enriquece a leitura pela chave composta de item, conta e transação.
A projeção preenche somente lacunas compatíveis, marca `recovered` e preserva
a revisão financeira mais recente. Ela reaproveita backups, a versão original
das linhas já armazenadas e a evidência anterior do vínculo. Abrir a prévia ou
chamar as ferramentas de consulta não altera a conciliação. Os backups continuam
privados. A reconstrução não exige novo consentimento ou migration.

## Sugestões para revisão

- Um nome completo correspondente a um único cadastro gera uma sugestão de pessoa
  de confiança média. Ao comparar lançamentos de mesmo valor, a pessoa em comum
  reforça a evidência e identifica recebimentos já vinculados a reembolso.
- A comparação de contas conectadas exige sentidos opostos, mesmo valor e moeda,
  datas próximas e uma referência de pagamento em comum ou os mesmos dados
  bancários dos dois participantes. Havendo várias contrapartes, o Hub apresenta
  a ambiguidade. Documentos iguais nos dois lados indicam possível titularidade
  comum.
- Use **Dados bancários da origem** na Caixa de Entrada. No MCP, use
  `hub_list_import_movements` com `search` e
  `hub_get_import_movement` para conferir a origem. A preparação da conciliação
  apresenta as evidências antes da confirmação.

## Conferência

`node scripts/audit-pluggy-metadata.mjs local` agrega os backups locais.
`api` consulta novembro de 2026 nas cinco instituições usando a configuração
local do Pluggy. `remote` verifica o bucket privado quando as credenciais do
servidor já estão presentes. O script emite contagens e códigos, sem publicar
payloads, documentos ou credenciais.

[Campos de transações do Pluggy](https://docs.pluggy.ai/en/docs/products/transactions)
· [Open Finance e conectores diretos](https://docs.pluggy.ai/en/docs/connections/open-finance-vs-direct-fields)
· [Instituições participantes do STR](https://www.bcb.gov.br/content/estabilidadefinanceira/str1/ParticipantesSTR.pdf)
