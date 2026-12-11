# Central de relatórios financeiros

A rota `/dashboard/reports` reúne 11 visões financeiras. Ela utiliza uma leitura
completa, paginada e restrita ao usuário autenticado. A interface, as exportações
e o MCP chamam o mesmo motor em `src/features/reports/analytics.ts`.

## Regras dos indicadores

Compras de cartão representam consumo. O pagamento da fatura representa saída
de caixa. Uma conta já representada pela compra ou fatura é referência na análise
de consumo. Os helpers em `decision/financial-roles.ts` também são usados pelo
resumo operacional do Dashboard e do Fluxo de Caixa para identificar contas
independentes e renda livre.

Receita real depende da natureza registrada. Recebimentos de reembolso entram
no caixa como dinheiro vinculado. Reembolsos a receber usam o cálculo existente
de saldo aberto, compensações e juros. Os saldos pendentes refletem a leitura
atual, mesmo quando a data de seleção é histórica.

Origens Pluggy sem lançamento oficial ficam como referência. Cadastros de
assinatura, parcelas já representadas e compras planejadas não entram no consumo
realizado. Os agrupamentos de consumo usam os registros realizados. As tabelas
também permitem consultar os demais estados.

O consumo pessoal utiliza a titularidade confirmada. Titularidade desconhecida
tem indicador próprio e alerta de cobertura parcial. A taxa de economia é a
relação entre receita real e consumo pessoal confirmado, e exige interpretação
desse alerta. As despesas de terceiros continuam disponíveis nas análises de
obrigações, faturas e caixa.

## Identificação dos cartões e anotações

Aplicar, após revisão em ambiente de teste, a migration
`20261210000100_financial_report_settings.sql`.

Ela reutiliza `import_batches.mapping_config` para os cadastros analíticos, seguindo
o armazenamento já usado pela memória comercial. O RPC `save_report_setting`
é security invoker, exige sessão, utiliza as políticas existentes de usuário,
valida pessoa/categoria, bloqueia números completos e mantém auditoria
transacional. Um lock por usuário e a versão esperada evitam sobrescritas
concorrentes. Repetir o mesmo cadastro devolve o identificador existente.

O formulário apresenta o mapeamento XP informado pelo usuário. Cada associação
precisa indicar a pessoa cadastrada. Desativar a associação encerra a sugestão
nas leituras seguintes. O número da transação, quando fornecido pelo Pluggy,
indica qual cartão adicional foi usado. O final do cartão principal não substitui
essa evidência.

As classificações confirmadas nos lançamentos prevalecem sobre a sugestão de
cartão. Uma anotação explicitamente confirmada nos relatórios permite outra
pessoa, titularidade, categoria ou tags para a análise. Ela tem escopo analítico
e não atualiza obrigações, conciliações ou reembolsos. A classificação financeira
oficial continua no fluxo existente da Caixa de Entrada.

As tags analíticas são adicionais às referências históricas do Organizze
disponíveis nos vínculos de origem. O formulário de lote acrescenta tags. Não
existe exclusão de tags históricas por esse fluxo.

## Filtros e exportações

Períodos usam os dias civis de Cuiabá. As perspectivas são compra, liquidação,
competência, vencimento e referência da fatura. Campos ausentes ficam fora de
uma seleção temporal que dependa deles. Favoritos são privados por usuário
no navegador e não sincronizam entre dispositivos.

Há filtros múltiplos por categoria, estabelecimento, pessoa, banco, conta,
final do cartão, titularidade, tags, tipo, status, origem e estado analítico.
Valor exato e intervalos reutilizam o parser monetário do Hub. Os gráficos
permitem barras, pilhas, linhas, áreas, pizza e rosca. Os itens clicáveis fazem
o detalhamento por filtro, e a tabela mostra todo o agrupamento paginado.

Excel e CSV exportam a seleção inteira. O Excel inclui indicadores, detalhes e
resumos. O PDF inclui período, filtros, cobertura, gráfico exibido, comparação
e tabelas de resumo paginadas. Conteúdo textual que pode iniciar fórmula em
planilhas é neutralizado.

## MCP e endpoints

- `GET /api/reports` carrega o modelo analítico autenticado com cache privado
  desativado. Uma falha de leitura completa impede a exibição de totais.
- `POST /api/reports` salva cadastros após validar sessão e mesma origem.
- `hub_get_financial_report` retorna indicadores, agrupamentos e comparativos
  da seleção inteira. Retorna até 100 linhas de detalhe por chamada.
- `hub_get_card_identities` consulta os cadastros persistidos.
- `hub_save_report_setting` exige confirmação explícita e escopo MCP de escrita.

O catálogo passa de 85 para 88 ferramentas, com 32 consultas quando escritas
estão desabilitadas. O endpoint do plugin e os escopos OAuth anteriores continuam
sendo usados. Atualizar a skill preparada no pacote requer a publicação do pacote.

## Cobertura e validação

`npm run test:reports` cobre papéis financeiros, filtros, seleção de mais de
mil linhas, comparativos, exceções, identificação de cartões, projeção do MCP
e consistência com os detalhes exportados. `npm run preview:reports` serve os
componentes reais com dados fictícios em `http://127.0.0.1:3195`.

A API Pluggy foi consultada em leitura para o caso de 19/11/2026. Ela apresenta
PPRO e PPRO *MICROSOFT, ambos de R$ 449,90, no cartão XP e pendentes de revisão.
Esses registros são possíveis duplicatas e permanecem separados.

A migration `20261210000100_financial_report_settings.sql` foi aplicada e
registrada em produção em 10/12/2026, após conferir ausência da versão, ausência
de chaves duplicadas e RLS com isolamento por proprietário. O RPC permanece
`security invoker`, sem execução anônima. Criação, repetição idempotente,
conflito de versão, atualização e auditoria foram testados sob o papel
`authenticated`, em uma transação integralmente revertida.

O commit `4ae3cf2` foi publicado no domínio oficial pelo deployment
`dpl_47CQarPg9oYfijatioGTg7oCLX5y`. A tela autenticada carregou os dados reais.
A descoberta OAuth, PKCE, resource binding e resposta 401 sem token passaram
no script de produção. Uma consulta MCP autenticada das conexões confirmou os
cinco bancos e o histórico Organizze. As três ferramentas novas têm cobertura
automatizada, mas sua chamada autenticada pelo ChatGPT ainda depende da
atualização do catálogo da conexão. A skill atualizada permanece preparada no
repositório; seu pacote não foi republicado nesta entrega.

O rollback da aplicação pode promover novamente o deployment anterior
`dpl_7kYHzMr5PPsVunLmj6KaeZtTqDRW`. A migration é aditiva e pode permanecer
instalada nesse rollback, preservando os cadastros analíticos já salvos.
Nenhum lançamento financeiro ou reembolso foi alterado na publicação.

Investimentos são saldos observados, com a cobertura que as integrações oferecem.
Evolução patrimonial e rendimentos realizados dependem de uma série e de
lançamentos que permitam distingui-los. Faturas com pagamento parcial acumulado
sem datas dos eventos não permitem reconstruir todo o caixa diário.

O lote de anotações salva cada registro de forma transacional. Se um registro
falhar, a tela informa quantos foram salvos e recarrega a versão atual. A revisão
em lote não faz confirmação implícita dos demais lançamentos.
