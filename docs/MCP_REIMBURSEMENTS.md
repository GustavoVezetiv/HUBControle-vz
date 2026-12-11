# Baixas de reembolsos pelo MCP

Use `hub_list_people` e `hub_list_pending_charges` para obter a pessoa, os títulos em aberto e suas versões. Em `hub_prepare_reimbursement_settlement`, informe `personId`, `effectiveDate`, `amountCents`, `idempotencyKey`, `allocation` e os títulos com `id` e `expectedUpdatedAt`. Use a mesma chave para repetir a mesma baixa.

Com `allocation: "automatic"`, o valor é distribuído pelo vencimento mais antigo. Para escolher o rateio, use `allocation: "manual"` e informe `amountCents` em cada título. A soma deve corresponder ao valor da baixa. A proposta informa o valor aplicado, os saldos antes e depois e se será registrada uma entrada.

Após conferir a proposta, `hub_confirm_reimbursement_settlement` aceita o ID e a frase `CONFIRMO A BAIXA`. Se um título, a movimentação ou a despesa mudou durante a revisão, prepare uma nova proposta. Repetir a confirmação idêntica devolve o resultado salvo.

## Pagamento recebido

Use `kind: "payment"`. O Hub gera uma entrada de reembolso para o valor recebido e mantém os títulos e seus saldos remanescentes. A entrada fica fora da renda livre. O vínculo de um título com uma entrada anterior permanece no cadastro, e a auditoria registra a nova entrada e sua distribuição pelos títulos.

Para vincular um crédito Meu Pluggy no mesmo registro, informe `bankSource` com `sourceKey` e `expectedUpdatedAt` de uma movimentação da Caixa de Entrada. O crédito deve estar liquidado, em reais, sem conciliação anterior e com o mesmo valor e a data do recebimento. Para vincular posteriormente, use a conciliação de recebimentos já registrados.

## Compensação não monetária

Use `kind: "compensation"`, informe a justificativa em `notes` e inclua a `expense` oficial com `table` (`accounts_payable` ou `credit_card_transactions`), `id` e `expectedUpdatedAt`. A despesa deve ser distinta da que originou o reembolso. O valor compensado abate o principal ainda em aberto e não pode exceder o saldo da despesa que ainda pode ser compensado.

A confirmação conserva a despesa usada como referência, o valor original do reembolso e os recebimentos anteriores. Só o abatimento de compensação é registrado, separado de `received_amount`, com justificativa e valores na auditoria. Nenhuma entrada financeira é gerada.
