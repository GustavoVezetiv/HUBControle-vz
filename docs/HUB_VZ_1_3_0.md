# HubVZ 1.3.0 — consistência da publicação e identidade visual

## Escopo

Versão do aplicativo e do plugin: 1.3.0. O handshake MCP agora anuncia a mesma
versão, substituindo o identificador antigo 1.0.0. O catálogo implementado tem
88 ferramentas, com 32 consultas quando as escritas estão desabilitadas.

A versão anterior em produção foi enviada pela CLI; `main` ainda apontava para
a release de novembro. A branch `codex/financial-reports` reúne os 13 commits
posteriores já publicados e esta revisão visual, sem recriar módulos.

## Plugin e conexão

Plugin preservado: `plugins_6aca5085e5ec8191979e7f79bee62d7f`.
Release: `pluginrel_6b1b6b579eb88191be21e71d25b91cfd`.
O pacote foi atualizado para 1.3.0 e lido novamente após a publicação.
Endpoint, escopos, CIMD, ícone, audiência privada e prompts foram preservados.

- `hub_get_financial_report`: indicadores, agrupamentos, comparações e detalhes
  paginados usando o mesmo motor da interface e das exportações.
- `hub_get_card_identities`: consulta das associações de finais de cartões.
- `hub_save_report_setting`: cadastro confirmado de associação de cartão ou
  anotação analítica; não altera o lançamento financeiro oficial.

O pacote novo está visível na página do plugin no ChatGPT. A conexão desta
sessão ainda apresenta o catálogo anterior, sem as três ferramentas novas.
Não confundir a atualização do pacote com a atualização do catálogo do host.
Atualize o plugin e abra um chat novo. Se ainda aparecerem 85 ferramentas,
renove a conexão OAuth pela interface do ChatGPT. Não são necessários novos
escopos, uma chave de API ou um segundo plugin.

O script `test:mcp:production:readonly` agora espera 88 ferramentas e testa as
novas consultas quando recebe um token OAuth válido em variável de ambiente.
Sem token, ele valida descoberta, PKCE, resource binding e desafio HTTP 401,
informando explicitamente que as chamadas autenticadas não foram executadas.
Não há fallback que contorne a autenticação ou extraia tokens do navegador.

## Banco e preservação

A consulta somente leitura em produção confirmou a migration
`20261210000100_financial_report_settings.sql`, o RPC correspondente e a ausência
de execução anônima. Nenhuma migration foi reaplicada nesta entrega.

Não havia associações de cartões persistidas na auditoria. O mapeamento XP
informado está disponível na interface para confirmação, sem inferir
responsabilidade financeira. Os testes verificam associação ativa por
instituição e final, inatividade, ambiguidade e prioridade da classificação
manual. Identificar o cartão não confirma a titularidade de cada compra.

Foi registrado um baseline privado de contagens e checksums de contas,
receitas, reembolsos, compras de cartão, faturas e registros de conciliação.
Screenshots e evidências com dados pessoais ficam em `.codex/evidence/`,
ignorado pelo Git. Não são anexados ao repositório público ou ao plugin.

## Design system

Tokens semânticos claro/escuro em `globals.css`; componentes compartilhados e
estilos em `design-system.css`, aplicados por `hub-design-v2` ao shell real.
Superfícies neutras, hierarquia tipográfica consistente, números tabulares,
bordas discretas, foco visível e movimento reduzido. Preferências de densidade
continuam disponíveis. A navegação ocupa 256 px e o cabeçalho foi simplificado.
Campos, botões, modais, tabelas, indicadores e estados vazios compartilham o
mesmo tratamento em todos os módulos.

Relatórios: navegação horizontal, filtros essenciais compactos, filtros
avançados expansíveis, quatro indicadores principais e os demais acessíveis
em um detalhamento. A tabela de agrupamentos é expansível. Gráficos têm eixos,
legendas, cores próprias para cada tema, suporte a alta densidade de pixels,
adaptação ao espaço disponível e seleção por clique ou botões acessíveis.
Comparativos percentuais continuam usando o cálculo existente; base zero é
identificada. PDF recebe cabeçalho e rodapé consistentes. XLSX e CSV preservam
os valores, as colunas e a proteção contra fórmulas; CSV não comporta estilo.

Referências de organização visual: [Linear](https://linear.app),
[Stripe](https://stripe.com/payments), [Vercel](https://vercel.com) e
[Organizze](https://www.organizze.com.br). Sem dependências novas.

## Validação e limites

- `npm run test:reports`: 6 testes aprovados.
- `npm run test:mcp`: 46 testes aprovados.
- `npm run lint`: aprovado.
- `npm run build`: aprovado.
- Navegador com componentes reais e dados fictícios: barras/rosca, filtro BRL
  `100,00`, combinação com busca, seleção vazia e viewport de 390 px sem
  transbordamento horizontal da página.
- Descoberta OAuth e desafio sem token em produção: aprovados.
- Chamadas autenticadas das três ferramentas novas neste host: pendentes da
  renovação do catálogo. Escritas financeiras não foram executadas.

Rollback: promover novamente o deployment anterior
`dpl_47CQarPg9oYfijatioGTg7oCLX5y`; manter a migration aditiva instalada.
Os cadastros analíticos e todos os dados financeiros permanecem intactos.
