# Retrospectiva da Revisão semanal

Em **Rotina → Revisão semanal → Retrospectiva**, escolha 7 dias, 1 mês, 3 meses, 9 meses ou 1 ano. O intervalo inclui o dia atual até a hora da consulta, no fuso de Cuiabá. Os períodos em meses usam o calendário.

## Como interpretar os números

- **Entregas** contam tarefas distintas pela data original de conclusão do Google Tasks. Duas coletas da mesma conclusão contam uma vez. Se uma tarefa é reaberta e concluída novamente com outra data, a lista mostra a última conclusão no intervalo e o número de conclusões. Uma conclusão sem data original é omitida da contagem.
- **Reaberturas** contam tarefas distintas que voltaram de concluída para aberta entre observações. A data mostrada é a da observação pelo Hub. Uma tarefa reaberta continua no histórico de entregas do intervalo em que foi concluída.
- **Projetos e listas** usam a tarefa-pai ou, na ausência de uma tarefa-pai identificada, a lista. Cada grupo tem entregas, tarefas com mudanças observadas e um exemplo com link. As mudanças incluem edição de título, notas ou prazo, troca de lista, priorização e reabertura.
- **Tarefas paradas** estavam abertas na última leitura completa dentro do período, com última atualização no Google anterior ao início do período e sem conclusão, reabertura ou mudança observada nesse intervalo. Uma espera explícita aparece junto da tarefa. Se não houve leitura completa no período, a contagem fica indisponível.
- **Cobertura** apresenta as datas da primeira e da última sincronização completa, quantas ocorreram no período e o maior intervalo de dias sem leitura. Antes da primeira coleta, podem existir conclusões datadas pelo Google. Mudanças que ocorreram e foram desfeitas entre duas coletas podem não ter sido observadas.

Os links abrem a tarefa no Google Tasks ou os detalhes da tarefa no Hub quando a origem não forneceu um link válido.

## Consulta e validação

A aba consulta as tabelas existentes com a sessão do usuário. As leituras incluem as coletas e os eventos do período e a última coleta completa anterior à janela, para identificar uma reabertura logo no início. A paginação tem ordem estável e verifica a contagem de cada página. Uma leitura truncada ou que muda de contagem durante a consulta permite tentar novamente. Nenhuma alteração é feita no Google Tasks.

A leitura do histórico busca até três páginas ao mesmo tempo e processa as observações na ordem em que ocorreram. A análise semanal só exibe uma espera inferida pelo Gemini quando ela tem uma referência de tarefa e um trecho verificável. Se o Gemini indicar a mesma tarefa como ação e espera, o Hub retira a ação e indica a dúvida.

`node --test tests/weekly-retrospective.test.mjs` valida os intervalos, datas de conclusão, reaberturas, agrupamento, esperas e leitura de múltiplas páginas.
