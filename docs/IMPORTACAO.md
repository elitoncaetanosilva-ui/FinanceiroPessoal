# Importação, deduplicação e classificação

Código: `src/server/import/` (pipeline, registro e importadores) e `src/server/domain/classification.ts`.
Testes: `tests/import.test.ts` (arquivos sintéticos no layout real e, localmente, os arquivos reais em `tests/fixtures/real/`).

## Fluxo

```
Upload → Identificação → Leitura → Validação → Deduplicação → Classificação → Prévia (lote DRAFT) → Revisão → Confirmação
```

1. **Upload** (`uploadAction`): .xls/.xlsx/.csv/.ofx até 5 MB; extensão e assinatura binária verificadas. No celular abre o seletor de arquivos do aparelho.
2. **Identificação**: cada importador dá uma nota de confiança (`detect`); o maior ≥ 0,5 vence. A conta é achada pela agência/número do arquivo;
   o cartão pelo final (inclui finais virtuais) ou pela instituição. Sem correspondência → a tela oferece escolher ou **cadastrar a partir do arquivo**
   (formulário pré-preenchido; ao salvar, o lote é identificado sozinho).
3. **Leitura** para `CanonicalRow` (data, descrição, valor no sinal do portador, parcela n/N, data da compra, id externo, se é pagamento).
4. **Prévia salva no banco** (`import_batches` + `import_rows`, com a linha bruta em `raw`): na Vercel não há memória entre requisições.
5. **Revisão**: por linha — importar / não importar / vincular ao existente; categoria (sugestão, escolha, "aplicar às semelhantes").
6. **Confirmação** (`commitBatch`) em **uma transação**, com trava do lote (`for update`): duplo clique ou duas abas não duplicam.
   Grava movimentos, parcelas futuras, vínculos, saldos de conferência e o total informado da fatura.
7. **Histórico de lotes** com contagens; **desfazer lote** a qualquer momento.

A prévia mostra: encontrados, novos, duplicados, que realizam previstos, possíveis duplicados, classificados, pendentes, pagamentos de fatura e erros;
e ainda: "saldo anterior do arquivo" (com botão para usá-lo como saldo inicial da conta), total da fatura informado × soma das linhas,
aviso de **arquivo já importado** (mesmo SHA-256) e linhas que **sumiram** de uma fatura aberta reimportada.

## Deduplicação (prioridade nº 1)

Em camadas, da mais forte para a mais fraca:

1. **Id original** (FITID do OFX, Identificador do Nubank conta) → chave `ext:<id>`.
2. **Chave por formato + índice de ocorrência** quando não há id:

   | Formato | Chave base |
   |---|---|
   | Extrato Itaú | `itau-cc \| data \| valor \| descrição` |
   | Fatura Itaú | `itau-card \| data da compra \| descrição \| valor \| n/N` |
   | Fatura Nubank | parcelada: `nu-card \| descrição sem "Parcela" \| valor \| n/N` · à vista: `nu-card \| data \| descrição \| valor` |
   | OFX sem FITID | `ofx \| data \| valor \| descrição` |

   A chave final recebe `| k`, onde **k é a ocorrência daquela chave dentro do arquivo**. Assim:
   - duas compras legítimas idênticas (mesmo dia, valor e descrição) → k = 1 e 2 → **as duas entram**;
   - o mesmo arquivo de novo → mesmas chaves → **nada entra**;
   - períodos sobrepostos → cada dia aparece inteiro nos dois arquivos → mesmas chaves;
   - um arquivo posterior com uma ocorrência a mais → só a nova entra.

   O banco tem **índice único** `(conta ou cartão, chave)` entre os não excluídos: mesmo com erro no código, duplicata é recusada (`on conflict do nothing`).
3. **Previsto correspondente**: parcela prevista (mesma chave, ou mesma descrição, n/N e valor ±5 centavos) ou ocorrência de recorrência
   (mesma conta, ±7 dias, valor na tolerância) → a linha **realiza** o previsto.
4. **Possível duplicado**: mesmo portador, mesmo valor, data ±3 dias, vindo de **outra fonte** (lançamento manual, outro formato, lado criado pelo sistema)
   → linha marcada para revisão com padrão **"vincular ao existente"** (mantém a categoria que você já deu). Linhas do mesmo formato nunca caem aqui (a chave já resolve).
   **Histórico migrado da planilha** (`source='MIGRATION'`) também cai aqui, com regra própria, porque a planilha guardava muitas
   compras no dia 1º do mês e com a descrição reescrita: no cartão, mesmo valor **na mesma fatura** (parcelas aceitam até R$ 1,00 / 2%
   de arredondamento); na conta, mesmo valor a ±7 dias, ou no mesmo mês se a linha migrada é do dia 1º. Uma parcela vinculada não projeta
   as próximas (elas já vieram da planilha). Sem isso, trazer uma fatura antiga pelo Open Finance duplicava a fatura inteira.
5. **Arquivo idêntico** (SHA-256) → aviso na prévia.

Por que não só "conta + data + valor + descrição": falharia com duas compras iguais no mesmo dia (falso duplicado) e com o mesmo evento
descrito de formas diferentes em dois formatos (falsa novidade). O índice de ocorrência resolve o primeiro caso; a camada 4 o segundo.

## Classificação automática

Ordem (`src/server/domain/classification.ts`):

1. **Suas regras** (criadas em Cadastros → Regras ou aprendidas ao classificar com "aplicar a semelhantes") — confiança 0,98.
2. **Regras do sistema** (dicionário herdado do conciliador e ampliado; `src/server/seed.ts`) — 0,90. Entradas só por padrões inequívocos
   (RENDIMENTO, RESGATE, SALARIO); TED/PIX recebidos genéricos **nunca** são classificados no chute.
3. **Histórico**: mesma descrição (núcleo) já classificada ≥ 2 vezes sempre na mesma categoria — 0,90; uma vez ou com conflito — 0,4–0,6 (só sugestão).

Com confiança ≥ **0,85** a linha já entra classificada; abaixo disso fica **pendente** com a sugestão exibida (tela Pendentes).
Regras aceitam filtro de sentido (entrada/saída), conta/cartão e faixa de valor; tipos: contém, começa com, igual, expressão regular.
Padrões mais longos e de maior prioridade vencem (evita "TIM" pegar "TIMY ALIMENTOS").
O padrão sugerido para uma regra aprendida (e o rótulo dos grupos em Pendentes → Agrupados) vem de `suggestPattern`
(`src/lib/text.ts`). Ele descarta os prefixos do extrato Open Finance ("Pagamento de Pix QR Code", "Compra débito",
"Débito automático DA", "TED recebida", "Saída"…) e palavras genéricas como PAGAMENTO/DEBITO. Sem isso, um toque
no grupo criava regras como "PAGAMENTO" → Internet, que pegavam quase toda a conta.

**Aprendizado**: ao classificar com "aplicar a semelhantes", o app cria a regra com o trecho sugerido (editável, ex.: `SERRA DIESE`, `ZAFFARI`)
e classifica na hora os pendentes que contêm o trecho.

**Pagamento de fatura** é detectado antes da categoria: padrões do cartão (`FATURA ITAU`, `NU PAGAMENT`) no extrato; linhas "Pagamento recebido"/
"Pagamento Debito Automatico" nos arquivos de fatura.

## Importadores existentes

| Id | Formato | Observações do layout real |
|---|---|---|
| `itau-extrato` | Extrato conta corrente Itaú (.xls BIFF / .xlsx) | Aba "Lançamentos"; agência/conta no topo; `SALDO ANTERIOR` e `SALDO TOTAL DISPONÍVEL DIA` → conferência; acentos quebrados corrigidos |
| `itau-fatura` | Fatura Itaú (.xlsx) | Título "… final 5850"; "Valor (parcial)/Total"; "Vencimento"; vários finais (virtuais) na mesma fatura; data original da compra nas parcelas |
| `nubank-cartao` | Fatura Nubank (.csv `date,title,amount`) | Valores pt-BR com espaço no sinal; "Parcela 2/4" no título; vencimento no nome do arquivo |
| `nubank-conta` | Extrato NuConta (.csv `Data,Valor,Identificador,Descrição`) | Identificador = id original |
| `ofx` | OFX 1.x/2.x (qualquer banco: Sicredi, Mercado Pago, BB, Caixa…) | FITID como id; LEDGERBAL como conferência de saldo |
| `pluggy` | Open Finance via API do Pluggy (sem arquivo) | Ver "Open Finance (Pluggy)" abaixo |

## Como adicionar um banco/formato

1. Crie `src/server/import/importers/<banco>-<formato>.ts` implementando `Importer` (`src/server/import/types.ts`):
   - `detect(file)` → 0..1 (olhe cabeçalho, nomes de abas, assinatura);
   - `parse(file)` → `ParsedFile` (valores **já no sinal do portador**; cartão: compra negativa);
   - `baseKey(row)` → chave estável entre reimportações (prefira o id do banco: `ext:<id>`);
   - para faturas com parcelas: `installmentKey(row, k)` e `groupKey(row)`.
2. Registre em `src/server/import/registry.ts`.
3. Crie um gerador sintético em `tests/fixtures.ts` e testes em `tests/import.test.ts` (reimportar = 0 novos; compras iguais no mesmo dia = todas entram).

Nada mais muda: deduplicação, classificação, revisão, vínculos e desfazer são do pipeline.

## Open Finance (Pluggy)

Código: `src/server/openfinance/` (cliente da API e sincronização) e `src/server/import/importers/pluggy.ts` (conversão).
Tela: Configurações → Open Finance. Testes: `tests/pluggy.test.ts` (API simulada, sem rede).

**Configuração**: `PLUGGY_CLIENT_ID` e `PLUGGY_CLIENT_SECRET` (dashboard.pluggy.ai) como variáveis de ambiente. Para uso pessoal, os bancos
são conectados no **Meu Pluggy** (Open Finance) e o **Item ID** de cada conexão é informado na tela. Nada de credencial bancária passa pelo app.

**Fluxo**: conexão (item) → contas e cartões do banco → ligação a uma conta/cartão do app (automática pelo número da conta ou final do
cartão; senão, à mão) com a data inicial → **Sincronizar** → lotes em revisão em Importações → confirmação, como num arquivo.

- A sincronização **não grava movimentos**: monta `ParsedFile` e chama `createBatchFromParsed` — dedup, classificação, revisão, desfazer
  são os do pipeline. Rede fora da transação (`fetchUpdates` → `applyUpdates` dentro de `writeTx`).
- Um lote por conta; no cartão, **um por fatura** (`creditCardMetadata.billId` → vencimento em `/bills`; sem fatura = fatura aberta,
  calculada pelo ciclo do cartão). O total da fatura do Pluggy vira o "total informado".
- **Sinal**: conta usa o valor do Pluggy (negativo = saída); cartão inverte (Pluggy: positivo = compra). Crédito no cartão com descrição
  de pagamento ("Pagamento recebido"…) = pagamento de fatura; estornos não.
- **Datas**: meia-noite UTC = data pura; qualquer outro horário vira o dia em São Paulo.
- **Conta: só transações POSTED**: pendentes mudam de id/valor e entram quando confirmadas. Com pendentes no período, o saldo do banco
  não é usado como conferência (não bateria).
- **Cartão: pendentes entram** (no Itaú as compras da fatura aberta ficam pendentes até a fatura fechar; sem elas a fatura atual não
  aparece). Chave `pluggy-pend|<id>|1`. Quando o banco confirma:
  - com o **mesmo id** → já conhecida, não volta;
  - com **outro id** → a confirmada cai em "possível duplicado" e é **vinculada** à pendente (a chave passa a `pluggy|…`), desde que a
    pendente não seja mais devolvida pelo banco; se ainda for, são duas compras e a confirmada entra como nova;
  - uma pendente nunca se vincula a outra transação do Pluggy (`Importer.ownFamily`).
  - Pendente trazida antes que o banco não devolve mais aparece no relatório ("confira se foi cancelada"); o app não apaga sozinho.
- **Chave**: `pluggy|<id da transação>|1`. Família própria (não `ext:`), para a camada "possível duplicado" achar o mesmo lançamento
  vindo antes por extrato/fatura/manual — ele é **vinculado**, não duplicado.
- **Busca**: em janelas de um mês (cada pedido fica abaixo do limite de 500 por página do Pluggy; janela cheia sem cursor é dividida),
  seguindo o cursor `next` quando vem. Cada página registra no log só o formato da resposta (`[pluggy] v2/transactions`).
- **Janela**: da data escolhida ao ligar ou, depois do primeiro lote confirmado, da última data confirmada menos 15 dias.
  Salvar a data inicial de novo (ou a migration 0006) liga `backfill`: a próxima sincronização busca tudo desde a data inicial. Transações já
  presentes num lote confirmado **ou em revisão** são omitidas — inclusive as marcadas "não importar" (não voltam a cada sincronização).
  Desfazer o lote permite trazê-las de novo.
- Parcelas: n/N e data da compra do `creditCardMetadata`; as futuras ficam previstas e são realizadas pela camada "previsto correspondente".
- Lotes do Pluggy são incrementais (`Importer.partial`): não acusam "linhas que sumiram" da fatura.
- **Relatório por conta**: cada sincronização mostra, por conta, quantas transações o Pluggy devolveu (e o intervalo de datas),
  quantas são novas, já trazidas, anteriores à data inicial ou pendentes — explica um "nada novo".
- **Contas novas na conexão**: cada sincronização grava as contas que o banco devolve. Uma conta que aparece depois (ex.: outro
  banco conectado no Meu Pluggy entra no mesmo item "MeuPluggy") surge na tela e, se casar pelo número, já fica ligada. Contas
  que já existiam e estão "não sincronizar" continuam assim.
- **Meu Pluggy**: itens do Meu Pluggy não aceitam `PATCH /items` (HTTP 400 "MeuPluggy item cant be updated"); a atualização com o
  banco é feita no próprio Meu Pluggy. A tela mostra quando os dados foram atualizados (`item.lastUpdatedAt`) e avisa se passou de 2 dias.
- **Rotina diária**: com o Pluggy configurado, o cron sincroniza todas as conexões e pede ao Pluggy dados novos
  (`PATCH /items/{id}`) para a próxima rodada. Na tela, "Pedir atualização ao banco" faz o mesmo.
- **Confirmação automática** (só na rotina diária, `applyUpdates(…, { autoCommit: true })`): o lote é confirmado sozinho quando
  `canAutoCommit` não vê decisão a tomar — nenhum possível duplicado, nenhum pagamento de fatura sem cartão identificado e nenhuma
  linha que sumiu de uma importação anterior da mesma fatura. Linhas sem categoria entram e vão para Pendentes. Busca de histórico
  (data inicial salva de novo) e "Sincronizar agora" sempre ficam em revisão.
  A compra do cartão que entrou pendente e volta confirmada com outro id (a pendente sumiu do banco) é vinculada sem revisão.
- **Avisos no Início** (`domain/alerts.ts`): importações esperando revisão; conexão com erro; rotina diária sem sincronizar há
  mais de 36 h; dados do banco no Pluggy com mais de 72 h (o Meu Pluggy não atualizou ou o consentimento venceu — renovar em
  my.pluggy.ai). Junto com "N lançamentos para classificar", é o que o app pede de você.
- Endpoints usados (`pluggy-client.ts`): `POST /auth`, `GET/PATCH /items/{id}`, `GET /accounts?itemId`, `GET /v2/transactions?accountId&dateFrom&dateTo` (cursor: `next` → `after`; o antigo `GET /transactions` responde 410),
  `GET /bills?accountId`. Base em `PLUGGY_BASE_URL` (opcional, para testes).

## Planilha CAIXA 2026 (desativada)

A planilha foi a fonte de dados até out/2026: a migração (`planilha.ts`) e a sincronização (`planilha-sync.ts`, tela e
variável `CAIXA_SYNC_B64` no build) trouxeram o histórico de jan a out/26, com chaves `mig|…`/`plan|…` e `source='MIGRATION'`.
Em dez/2026 o usuário decidiu usar **só o Open Finance**: o código da planilha e a conciliação de receitas informadas
(`incomes.ts`, `INCOMES_JSON`) foram removidos; o histórico migrado continua no app, e a camada 4 da deduplicação impede que o
Open Finance o duplique. Arquivos do banco (.xls/.csv/.ofx) continuam aceitos como reserva (ex.: Nubank fora do Pluggy).

## Fechamento dos meses pelo controle manual

`src/server/domain/closing.ts` (`closeMonths`): no controle manual a conta paga a fatura de cada cartão no mês de
vencimento (saldo final = inicial + entradas − saídas, compras do cartão no mês da fatura). O histórico migrado deixa as
faturas "quitadas à mão", sem o débito na conta. O fechamento ajusta o saldo inicial informado, lança o **pagamento de
cada fatura vencida** pela conta (no vencimento ou na data/descrição reais do extrato, para a importação futura
reconhecer) e registra o saldo final de cada mês como conferência. Verificado com os arquivos reais
(teste com os arquivos reais, removido junto com a planilha): jan a set/26 fecharam no centavo com o controle manual. Aplicação pontual: `CLOSE_JSON`.
