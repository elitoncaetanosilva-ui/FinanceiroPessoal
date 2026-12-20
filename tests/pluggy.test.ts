import { describe, it, expect, beforeAll } from 'vitest';
import { setup, account, card, inTx, type TestEnv } from './helpers';
import { itauExtrato } from './fixtures';
import { batchRows, commitBatch, createBatch, getBatch, setRowDecision } from '@/server/import/pipeline';
import { pluggyDate, toCanonical } from '@/server/import/importers/pluggy';
import { PluggyClient, cursorFrom, type PluggyAccount, type PluggyBill, type PluggyTransaction } from '@/server/openfinance/pluggy-client';
import { applyUpdates, fetchItem, fetchUpdates, linkAccount, listItems, saveItem } from '@/server/openfinance/sync';
import { accountBalances } from '@/server/domain/balances';

const ITEM = '0b2c3d4e-1111-4222-8333-444455556666';

/** API do Pluggy em memória: mesmas rotas e formatos que o cliente usa. */
function fakePluggy() {
  const state = {
    accounts: [] as PluggyAccount[],
    txs: new Map<string, PluggyTransaction[]>(),
    bills: new Map<string, PluggyBill[]>(),
    calls: [] as string[],
    authCalls: 0,
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const f: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    state.calls.push(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`);
    if (u.pathname === '/auth') {
      state.authCalls++;
      const b = JSON.parse(String(init?.body));
      return b.clientId === 'id' && b.clientSecret === 'secret' ? json({ apiKey: 'k' }) : json({ message: 'unauthorized' }, 401);
    }
    if ((init?.headers as Record<string, string>)['X-API-KEY'] !== 'k') return json({}, 403);
    if (u.pathname === `/items/${ITEM}`) return json({ id: ITEM, status: 'UPDATED', connector: { id: 201, name: 'Itaú' } });
    if (u.pathname === '/accounts') return json({ results: state.accounts });
    if (u.pathname === '/bills') return json({ results: state.bills.get(u.searchParams.get('accountId')!) ?? [] });
    if (u.pathname === '/transactions') return json({ message: 'Use GET /v2/transactions with cursor pagination instead.' }, 410);
    if (u.pathname === '/v2/transactions') {
      const allowed = new Set(['accountId', 'dateFrom', 'dateTo', 'after']);
      if ([...u.searchParams.keys()].some(k => !allowed.has(k))) return json({ message: 'unknown query param' }, 400);
      // o cursor carrega o filtro original, como no Pluggy
      const cur = u.searchParams.get('after') ? JSON.parse(Buffer.from(u.searchParams.get('after')!, 'base64url').toString()) : null;
      const accountId = u.searchParams.get('accountId')!;
      const from = cur?.from ?? u.searchParams.get('dateFrom'), to = cur?.to ?? u.searchParams.get('dateTo') ?? '9999';
      const offset = cur?.offset ?? 0;
      const all = (state.txs.get(accountId) ?? []).filter(t => t.date.slice(0, 10) >= from && t.date.slice(0, 10) <= to);
      const size = 2;   // páginas pequenas para exercitar o cursor
      const more = offset + size < all.length;
      const after = Buffer.from(JSON.stringify({ from, to, offset: offset + size })).toString('base64url');
      return json({ results: all.slice(offset, offset + size), next: more ? `accountId=${accountId}&after=${after}` : null });
    }
    return json({}, 404);
  };
  return { state, fetch: f, client: new PluggyClient({ clientId: 'id', clientSecret: 'secret', fetch: f }) };
}

const tx = (id: string, date: string, description: string, amount: number, extra: Partial<PluggyTransaction> = {}): PluggyTransaction =>
  ({ id, date: `${date}T03:00:00.000Z`, description, amount, status: 'POSTED', type: amount < 0 ? 'DEBIT' : 'CREDIT', ...extra });

async function sync(env: TestEnv, client: PluggyClient, ofItemId: string) {
  const f = await fetchUpdates(env.ctx, client, ofItemId);
  return inTx(env, ctx => applyUpdates(ctx, f));
}
const count = async (env: TestEnv, where = 'true', params: unknown[] = []) =>
  (await env.db.query<{ n: number }>(`select count(*)::int as n from movements where deleted_at is null and ${where}`, params))[0].n;

describe('Pluggy — conversões', () => {
  it('cursor: extrai o after do next (query string, URL ou cursor puro)', () => {
    expect(cursorFrom('accountId=a&after=abc%3D')).toBe('abc=');
    expect(cursorFrom('?accountId=a&after=xyz')).toBe('xyz');
    expect(cursorFrom('https://api.pluggy.ai/v2/transactions?accountId=a&after=k1')).toBe('k1');
    expect(cursorFrom('k2')).toBe('k2');
    expect(cursorFrom(null)).toBeUndefined();
  });
  it('datas: meia-noite UTC é data pura; outros horários viram o dia em São Paulo', () => {
    expect(pluggyDate('2026-09-01T00:00:00.000Z')).toBe('2026-09-01');
    expect(pluggyDate('2026-09-01T03:00:00.000Z')).toBe('2026-09-01');
    expect(pluggyDate('2026-09-02T01:30:00.000Z')).toBe('2026-09-01');   // 22:30 em SP
    expect(pluggyDate('2026-09-01')).toBe('2026-09-01');
  });
  it('sinal: conta mantém; cartão inverte (compra negativa) e reconhece pagamento', () => {
    expect(toCanonical(tx('a', '2026-09-01', 'PIX', -20.5), 'ACCOUNT', 0).amountCents).toBe(-2050);
    expect(toCanonical(tx('b', '2026-09-01', 'MERCADO', 99.9), 'CARD', 0).amountCents).toBe(-9990);
    const pay = toCanonical(tx('c', '2026-09-10', 'Pagamento recebido', -1500), 'CARD', 0);
    expect(pay.amountCents).toBe(150000);
    expect(pay.isCardPayment).toBe(true);
    expect(toCanonical(tx('d', '2026-09-10', 'Estorno LOJA', -30), 'CARD', 0).isCardPayment).toBe(false);
  });
});

describe('Pluggy — paginação', () => {
  it('sem cursor e com respostas cortadas, a busca mês a mês não perde transações', async () => {
    // 2 transações por mês de jan a abr; o "Pluggy" devolve no máximo 3 por pedido, as mais recentes, e nunca dá o cursor
    const all = ['01', '02', '03', '04'].flatMap(m => [tx(`a${m}`, `2026-${m}-05`, 'X', -1), tx(`b${m}`, `2026-${m}-20`, 'Y', -2)]);
    const f: typeof fetch = async (input) => {
      const u = new URL(String(input));
      if (u.pathname === '/auth') return new Response(JSON.stringify({ apiKey: 'k' }));
      const from = u.searchParams.get('dateFrom')!, to = u.searchParams.get('dateTo')!;
      const hit = all.filter(t => t.date.slice(0, 10) >= from && t.date.slice(0, 10) <= to).reverse().slice(0, 3);
      return new Response(JSON.stringify({ results: hit, next: null }));
    };
    const c = new PluggyClient({ clientId: 'id', clientSecret: 's', fetch: f });
    const got = await c.listTransactions('acc', '2026-01-01', '2026-04-30');
    expect(got.map(t => t.id).sort()).toEqual(all.map(t => t.id).sort());
  });
});

describe('Pluggy — sincronização', () => {
  let env: TestEnv; let acc: string; let crd: string; let api: ReturnType<typeof fakePluggy>; let ofItemId: string;

  beforeAll(async () => {
    env = await setup();
    acc = await account(env, 'Itaú', 'CHECKING', 100000, '2026-08-31');
    await env.db.query(`update accounts set number='01234-5' where id=$1`, [acc]);
    crd = await card(env, 'Itaú Click', 10, 17);
    api = fakePluggy();
    api.state.accounts = [
      { id: 'acc-1', type: 'BANK', subtype: 'CHECKING_ACCOUNT', name: 'Conta Corrente', number: '0001/01234-5', balance: 1000 - 20 - 17 - 17 + 3000 },
      { id: 'card-1', type: 'CREDIT', subtype: 'CREDIT_CARD', name: 'Itaú Click Visa', number: '1234', balance: 250 },
    ];
    api.state.txs.set('acc-1', [
      tx('t1', '2026-09-01', 'PIX QRS SERRA DIESE01/09', -20),
      tx('t2', '2026-09-02', 'PAY MINI 02/09', -17),
      tx('t3', '2026-09-02', 'PAY MINI 02/09', -17),       // compra igual no mesmo dia: entra também
      tx('t4', '2026-09-03', 'TED 001.3220.TITULAR', 3000),
    ]);
    api.state.txs.set('card-1', [
      tx('c1', '2026-08-05', 'RESTAURANTE BOM', 150, { creditCardMetadata: { billId: 'bill-9' } }),
      tx('c2', '2026-08-20', 'Pagamento recebido', -150, { creditCardMetadata: { billId: 'bill-9' } }),
      tx('c3', '2026-09-03', 'FARMACIA', 100),
      tx('c4', '2026-09-04', 'LOJA X', 300, { creditCardMetadata: { installmentNumber: 1, totalInstallments: 3, purchaseDate: '2026-09-04T03:00:00.000Z' } }),
      tx('c5', '2026-09-05', 'UBER *TRIP', 25, { status: 'PENDING' }),
    ]);
    api.state.bills.set('card-1', [{ id: 'bill-9', dueDate: '2026-09-17T00:00:00.000Z', totalAmount: 150 }]);
  });

  it('conecta o item e liga sozinho a conta pelo número', async () => {
    const data = await fetchItem(api.client, ITEM);
    ofItemId = await inTx(env, ctx => saveItem(ctx, data));
    const [it] = await listItems(env.ctx);
    expect(it.connector_name).toBe('Itaú');
    const conta = it.accounts.find(a => a.external_id === 'acc-1')!;
    expect(conta.account_id).toBe(acc);
    expect(conta.sync_from).toBe('2026-09-01');   // sem movimentos: dia seguinte ao saldo inicial
    const cartao = it.accounts.find(a => a.external_id === 'card-1')!;
    expect(cartao.card_id).toBeNull();            // final 1234 não cadastrado e cartão sem instituição → fica para ligar à mão
  });

  it('liga o cartão à mão e escolhe a data inicial', async () => {
    const [it] = await listItems(env.ctx);
    const cartao = it.accounts.find(a => a.external_id === 'card-1')!;
    await inTx(env, ctx => linkAccount(ctx, cartao.id, { cardId: crd }, '2026-08-01'));
    const conta = it.accounts.find(a => a.external_id === 'acc-1')!;
    await expect(inTx(env, ctx => linkAccount(ctx, conta.id, { cardId: crd }))).rejects.toThrow(/conta do app/);
  });

  it('sincroniza: cria lotes em revisão pelo pipeline (conta, fatura fechada, fatura aberta)', async () => {
    const r = await sync(env, api.client, ofItemId);
    expect(r.error).toBeUndefined();
    expect(r.batches).toHaveLength(3);
    expect(r.newRows).toBe(4 + 2 + 3);            // no cartão a pendente (c5) já entra na fatura aberta
    const repCard = r.report.find(x => x.kind === 'CARD')!;
    expect(repCard).toMatchObject({ fetched: 5, added: 5, pending: 1, known: 0, first: '2026-08-05', last: '2026-09-05' });
    expect(api.state.authCalls).toBe(1);          // reaproveita a apiKey
    expect(api.state.calls.filter(c => c.includes('/v2/transactions') && c.includes('after=')).length).toBeGreaterThan(0);   // seguiu o cursor
    expect(api.state.calls.some(c => c.includes('GET /transactions'))).toBe(false);                 // endpoint antigo (410) não é usado

    const batches = await Promise.all(r.batches.map(id => getBatch(env.ctx, id)));
    const contaB = batches.find(b => b.account_id === acc)!;
    expect(contaB.importer_id).toBe('pluggy');
    const rows = await batchRows(env.ctx, contaB.id);
    expect(rows.map(x => x.dedup_key)).toEqual(['pluggy|t1|1', 'pluggy|t2|1', 'pluggy|t3|1', 'pluggy|t4|1']);
    expect(rows.find(x => x.description.startsWith('PIX QRS SERRA'))!.category_id).toBeTruthy();   // regra do sistema
    expect(rows.find(x => x.description.startsWith('TED'))!.category_id).toBeNull();               // entrada genérica → pendente

    const fechada = batches.find(b => b.card_id === crd && b.statement_due_date === '2026-09-17')!;
    const fr = await batchRows(env.ctx, fechada.id);
    expect(fr.find(x => x.description === 'Pagamento recebido')!.row_kind).toBe('CARD_PAYMENT');
    expect(fechada.info.parsed.card?.reportedTotalCents).toBe(15000);

    const aberta = batches.find(b => b.card_id === crd && b.statement_due_date !== '2026-09-17')!;
    const ar = await batchRows(env.ctx, aberta.id);
    expect(ar.find(x => x.description === 'UBER *TRIP')!.dedup_key).toBe('pluggy-pend|c5|1');

    for (const id of r.batches) await inTx(env, ctx => commitBatch(ctx, id));
    expect(await count(env, 'account_id=$1', [acc])).toBe(4);
    expect(await count(env, `card_id=$1 and status='REALIZED' and amount_cents<0`, [crd])).toBe(4);   // restaurante, farmácia, parcela 1, uber (pendente)
    expect(await count(env, `card_id=$1 and status='PLANNED'`, [crd])).toBe(2);                     // parcelas 2 e 3 previstas
    const bal = (await accountBalances(env.ctx)).find(a => a.id === acc)!;
    expect(bal.balance_cents).toBe(100000 - 2000 - 1700 - 1700 + 300000);
    expect(bal.checkpoint?.diff).toBe(0);         // saldo do banco confere
  });

  it('sincronizar de novo não traz nada', async () => {
    const before = await count(env);
    const r = await sync(env, api.client, ofItemId);
    expect(r.batches).toHaveLength(0);
    expect(await count(env)).toBe(before);
    const repConta = r.report.find(x => x.kind === 'ACCOUNT')!;
    expect(repConta.added).toBe(0);
    expect(repConta.known).toBe(repConta.fetched);   // "nada novo" explicado: tudo já tinha vindo
  });

  it('só as transações novas entram; a pendente confirmada com o mesmo id não duplica; "não importar" não volta', async () => {
    api.state.txs.get('acc-1')!.push(tx('t5', '2026-09-06', 'PADARIA', -12.5), tx('t6', '2026-09-06', 'BANCA', -3));
    api.state.txs.get('card-1')!.find(t => t.id === 'c5')!.status = 'POSTED';
    api.state.accounts[0].balance = (api.state.accounts[0].balance ?? 0) - 15.5;
    const r = await sync(env, api.client, ofItemId);
    expect(r.newRows).toBe(2);
    expect(await count(env, `description='UBER *TRIP'`)).toBe(1);
    const rows = (await Promise.all(r.batches.map(id => batchRows(env.ctx, id)))).flat();
    const banca = rows.find(x => x.description === 'BANCA')!;
    await inTx(env, ctx => setRowDecision(ctx, banca.id, { action: 'SKIP' }));
    for (const id of r.batches) await inTx(env, ctx => commitBatch(ctx, id));
    expect(await count(env, `description='BANCA'`)).toBe(0);
    const again = await sync(env, api.client, ofItemId);
    expect(again.batches).toHaveLength(0);        // a linha pulada não volta
  });

  it('cartão: pendente confirmada com outro id é vinculada; compra igual ainda pendente entra como nova', async () => {
    const txs = api.state.txs.get('card-1')!;
    txs.push(tx('p1', '2026-09-07', 'CAFE CENTRAL', 9.5, { status: 'PENDING' }));
    let r = await sync(env, api.client, ofItemId);
    expect(r.newRows).toBe(1);
    for (const id of r.batches) await inTx(env, ctx => commitBatch(ctx, id));
    const before = await count(env, 'card_id=$1', [crd]);

    // o banco confirma p1 com outro id (p1 some) e aparece outra compra igual, ainda pendente (p2)
    txs.splice(txs.findIndex(t => t.id === 'p1'), 1);
    txs.push(tx('p1-ok', '2026-09-08', 'CAFE CENTRAL', 9.5), tx('p2', '2026-09-08', 'CAFE CENTRAL', 9.5, { status: 'PENDING' }));
    r = await sync(env, api.client, ofItemId);
    expect(r.report.find(x => x.kind === 'CARD')!.vanished).toBe(1);
    const rows = (await Promise.all(r.batches.map(id => batchRows(env.ctx, id)))).flat();
    expect(rows.find(x => x.external_id === 'p1-ok')).toMatchObject({ status: 'POSSIBLE_DUPLICATE', action: 'LINK' });
    expect(rows.find(x => x.external_id === 'p2')).toMatchObject({ status: 'NEW', action: 'IMPORT' });
    for (const id of r.batches) await inTx(env, ctx => commitBatch(ctx, id));
    expect(await count(env, 'card_id=$1', [crd])).toBe(before + 1);   // só p2 é compra nova
    expect(await count(env, `card_id=$1 and dedup_key='pluggy|p1-ok|1'`, [crd])).toBe(1);
    const again = await sync(env, api.client, ofItemId);
    expect(again.batches).toHaveLength(0);
    expect(again.report.find(x => x.kind === 'CARD')!.vanished).toBeUndefined();
  });

  it('cartão: confirmada com outro id não substitui uma pendente que o banco ainda devolve', async () => {
    const txs = api.state.txs.get('card-1')!;
    txs.push(tx('q1', '2026-09-09', 'PADARIA SOL', 7, { status: 'PENDING' }));
    let r = await sync(env, api.client, ofItemId);
    for (const id of r.batches) await inTx(env, ctx => commitBatch(ctx, id));
    const before = await count(env, 'card_id=$1', [crd]);
    txs.push(tx('q2', '2026-09-10', 'PADARIA SOL', 7));   // outra compra igual, já confirmada; q1 continua pendente
    r = await sync(env, api.client, ofItemId);
    const [row] = (await Promise.all(r.batches.map(id => batchRows(env.ctx, id)))).flat();
    expect(row).toMatchObject({ external_id: 'q2', status: 'NEW', action: 'IMPORT' });
    for (const id of r.batches) await inTx(env, ctx => commitBatch(ctx, id));
    expect(await count(env, 'card_id=$1', [crd])).toBe(before + 1);
  });

  it('salvar a data inicial de novo busca todo o histórico uma vez (o que já veio é ignorado)', async () => {
    const [it] = await listItems(env.ctx);
    const conta = it.accounts.find(a => a.external_id === 'acc-1')!;
    api.state.txs.get('acc-1')!.push(tx('t0', '2026-08-10', 'ESQUECIDA', -1));   // antiga, antes da data inicial atual
    const r1 = await sync(env, api.client, ofItemId);
    expect(r1.newRows).toBe(0);
    await inTx(env, ctx => linkAccount(ctx, conta.id, { accountId: acc }, '2026-08-01'));
    const r2 = await sync(env, api.client, ofItemId);
    expect(r2.newRows).toBe(1);
    const rep = r2.report.find(x => x.kind === 'ACCOUNT')!;
    expect(rep.from).toBe('2026-08-01');
    // lote só com 10/08: o saldo do Pluggy é o de hoje, não o daquele dia → não vira conferência
    expect((await getBatch(env.ctx, r2.batches[0])).info.parsed.balances).toEqual([]);
    for (const id of r2.batches) await inTx(env, ctx => commitBatch(ctx, id));
    const r3 = await sync(env, api.client, ofItemId);
    expect(r3.report.find(x => x.kind === 'ACCOUNT')!.from > '2026-08-01').toBe(true);   // volta ao incremental
  });

  it('o que já veio por arquivo aparece como possível duplicado (vincular), não duplica', async () => {
    const f = itauExtrato([['10/09/2026', 'SUPERMERCADO ZAFFARI', -80]], 0);
    const fileBatch = await inTx(env, ctx => createBatch(ctx, { name: 'extrato.xls', bytes: f.bytes }));
    await env.db.query('update import_batches set account_id=$2 where id=$1', [fileBatch, acc]);
    const { prepareBatch } = await import('@/server/import/pipeline');
    await inTx(env, ctx => prepareBatch(ctx, fileBatch));
    await inTx(env, ctx => commitBatch(ctx, fileBatch));
    const before = await count(env, 'account_id=$1', [acc]);

    api.state.txs.get('acc-1')!.push(tx('t7', '2026-09-11', 'ZAFFARI SUPERMERCADOS', -80));
    const r = await sync(env, api.client, ofItemId);
    const [row] = await batchRows(env.ctx, r.batches[0]);
    expect(row.status).toBe('POSSIBLE_DUPLICATE');
    expect(row.action).toBe('LINK');
    await inTx(env, ctx => commitBatch(ctx, r.batches[0]));
    expect(await count(env, 'account_id=$1', [acc])).toBe(before);
  });

  it('conta que aparece depois na conexão (outro banco no Meu Pluggy) entra na tela e é ligada pelo número', async () => {
    const nu = await account(env, 'Nubank Conta', 'DIGITAL', 85, '2026-09-30');
    await env.db.query(`update accounts set number='34478014-3' where id=$1`, [nu]);
    api.state.accounts.push(
      { id: 'nu-acc', type: 'BANK', subtype: 'CHECKING_ACCOUNT', name: 'Nu Pagamentos', number: '34478014-3', balance: 0.85 },
      { id: 'nu-card', type: 'CREDIT', subtype: 'CREDIT_CARD', name: 'platinum', number: null, balance: 1340.51 },
    );
    await sync(env, api.client, ofItemId);
    const [it] = await listItems(env.ctx);
    expect(it.accounts.find(a => a.external_id === 'nu-acc')!.account_id).toBe(nu);
    expect(it.accounts.find(a => a.external_id === 'nu-card')).toMatchObject({ kind: 'CARD', card_id: null });   // fica para ligar à mão
    // uma conta deixada "não sincronizar" não é religada sozinha
    await inTx(env, ctx => linkAccount(ctx, it.accounts.find(a => a.external_id === 'nu-acc')!.id, {}));
    await sync(env, api.client, ofItemId);
    const [again] = await listItems(env.ctx);
    expect(again.accounts.find(a => a.external_id === 'nu-acc')!.account_id).toBeNull();
  });

  it('rotina diária: confirma sozinha o lote sem decisão; o com possível duplicado fica em revisão', async () => {
    const before = await count(env, 'account_id=$1', [acc]);
    api.state.txs.get('acc-1')!.push(tx('t8', '2026-09-12', 'FARMACIA POPULAR', -22));
    const f1 = await fetchUpdates(env.ctx, api.client, ofItemId);
    const r1 = await inTx(env, ctx => applyUpdates(ctx, f1, { autoCommit: true }));
    expect(r1.committed).toHaveLength(1);
    expect((await getBatch(env.ctx, r1.committed![0])).status).toBe('COMMITTED');
    expect(await count(env, 'account_id=$1', [acc])).toBe(before + 1);

    // lançamento à mão de mesmo valor e data → possível duplicado → não confirma sozinho
    await env.db.query(
      `with m as (insert into movements(user_id, account_id, amount_cents, date, competence, description, normalized_description, status, source, paid_date)
         values ($1,$2,-4500,'2026-09-13','2026-09-01','Mercado à mão','MERCADO A MAO','REALIZED','MANUAL','2026-09-13') returning id)
       insert into movement_splits(user_id, movement_id, amount_cents) select $1, id, -4500 from m`, [env.userId, acc]);
    api.state.txs.get('acc-1')!.push(tx('t9', '2026-09-13', 'SUPER BOM', -45));
    const f2 = await fetchUpdates(env.ctx, api.client, ofItemId);
    const r2 = await inTx(env, ctx => applyUpdates(ctx, f2, { autoCommit: true }));
    expect(r2.batches).toHaveLength(1);
    expect(r2.committed).toEqual([]);
    expect((await getBatch(env.ctx, r2.batches[0])).status).toBe('DRAFT');
    await inTx(env, ctx => commitBatch(ctx, r2.batches[0]));
  });

  it('rotina diária: compra pendente que volta confirmada com outro id é vinculada sozinha, sem duplicar', async () => {
    const txs = api.state.txs.get('card-1')!;
    txs.push(tx('w1', '2026-09-14', 'LIVRARIA LUZ', 33, { status: 'PENDING' }));
    const f1 = await fetchUpdates(env.ctx, api.client, ofItemId);
    const r1 = await inTx(env, ctx => applyUpdates(ctx, f1, { autoCommit: true }));
    expect(r1.committed).toHaveLength(1);
    const before = await count(env, 'card_id=$1', [crd]);
    txs.splice(txs.findIndex(t => t.id === 'w1'), 1);
    txs.push(tx('w1-ok', '2026-09-15', 'LIVRARIA LUZ', 33));
    const f2 = await fetchUpdates(env.ctx, api.client, ofItemId);
    const r2 = await inTx(env, ctx => applyUpdates(ctx, f2, { autoCommit: true }));
    expect(r2.batches).toHaveLength(1);
    expect(r2.committed).toEqual(r2.batches);
    expect(await count(env, 'card_id=$1', [crd])).toBe(before);
    expect(await count(env, `card_id=$1 and dedup_key='pluggy|w1-ok|1'`, [crd])).toBe(1);
  });

  it('Início avisa: lote esperando revisão e conexão sem sincronizar', async () => {
    const { homeAlerts } = await import('@/server/domain/alerts');
    await env.db.query(`update of_items set data_updated_at = now() where id=$1`, [ofItemId]);   // o Pluggy de teste devolve uma data fixa
    let a = await homeAlerts(env.ctx);
    expect(a).toEqual({ reviewBatches: 0, sync: [] });
    api.state.txs.get('acc-1')!.push(tx('t10', '2026-09-20', 'QUALQUER', -46));
    await env.db.query(`update of_items set last_sync_at = now() - interval '3 days' where id=$1`, [ofItemId]);
    a = await homeAlerts(env.ctx);
    expect(a.sync[0].message).toMatch(/não sincroniza/);
    await env.db.query(`update of_items set last_sync_at = now(), data_updated_at = now() - interval '5 days' where id=$1`, [ofItemId]);
    expect((await homeAlerts(env.ctx)).sync[0].message).toMatch(/Meu Pluggy/);
    await env.db.query(`update of_items set data_updated_at = now() where id=$1`, [ofItemId]);
    const r = await sync(env, api.client, ofItemId);   // "Sincronizar agora": fica em revisão
    expect((await homeAlerts(env.ctx)).reviewBatches).toBe(r.batches.length);
    for (const id of r.batches) await inTx(env, ctx => commitBatch(ctx, id));
    expect((await homeAlerts(env.ctx)).reviewBatches).toBe(0);
  });

  it('busca de histórico nunca é confirmada sozinha', async () => {
    const [it] = await listItems(env.ctx);
    const conta = it.accounts.find(a => a.external_id === 'acc-1')!;
    api.state.txs.get('acc-1')!.push(tx('t-old', '2026-08-12', 'ANTIGA', -2));
    await inTx(env, ctx => linkAccount(ctx, conta.id, { accountId: acc }, '2026-08-01'));
    const f = await fetchUpdates(env.ctx, api.client, ofItemId);
    const r = await inTx(env, ctx => applyUpdates(ctx, f, { autoCommit: true }));
    expect(r.newRows).toBe(1);
    expect(r.committed).toEqual([]);
    for (const id of r.batches) await inTx(env, ctx => commitBatch(ctx, id));
  });

  it('erro do Pluggy fica registrado na conexão, sem quebrar', async () => {
    const client = new PluggyClient({ clientId: 'id', clientSecret: 'errado', fetch: api.fetch });
    const r = await sync(env, client, ofItemId);
    expect(r.error).toMatch(/credenciais/);
    const [it] = await listItems(env.ctx);
    expect(it.last_error).toMatch(/credenciais/);
  });
});

describe('Pluggy — histórico migrado da planilha', () => {
  it('fatura antiga trazida pelo banco não duplica o que veio da planilha (data do dia 1º, descrição diferente)', async () => {
    const env = await setup();
    const crd = await card(env, 'Itaú Black', 30, 7);
    const api = fakePluggy();
    api.state.accounts = [{ id: 'card-9', type: 'CREDIT', subtype: 'CREDIT_CARD', name: 'Itau Black', number: '5850', balance: 0 }];
    const bill = { creditCardMetadata: { billId: 'b3' } };
    api.state.txs.set('card-9', [
      tx('m1', '2026-02-05', 'BotequimSpLtdaSAO PAULOBRA', 1693.47, bill),
      tx('m2', '2026-02-14', 'VIA ECONOMIA ATACADICAXIAS DO SULBRA', 432.07, bill),
      tx('m3', '2026-01-06', 'Azul SegurosSAO PA02/10', 152.07, { creditCardMetadata: { billId: 'b3', installmentNumber: 2, totalInstallments: 10, purchaseDate: '2026-01-06T03:00:00.000Z' } }),
      tx('m4', '2026-02-20', 'LOJA NOVA', 10, bill),
    ]);
    api.state.bills.set('card-9', [{ id: 'b3', dueDate: '2026-03-09T00:00:00.000Z', totalAmount: 2287.61 }]);

    // o que a migração da planilha gravou: fatura de março, tudo no dia 1º, descrições da planilha
    const { ensureStatement } = await import('@/server/domain/statements');
    const c = { id: crd, closing_day: 30, due_day: 7 };
    const mar = await inTx(env, ctx => ensureStatement(ctx, c, '2026-03-01'));
    const abr = await inTx(env, ctx => ensureStatement(ctx, c, '2026-04-01'));
    const mig = async (st: string, comp: string, desc: string, cents: number, n: number) => env.db.query(
      `with m as (insert into movements(user_id, card_id, statement_id, amount_cents, date, competence, description, normalized_description, status, source, dedup_key)
         values ($1,$2,$3,$4,$5,$5,$6,upper($6),'REALIZED','MIGRATION',$7) returning id)
       insert into movement_splits(user_id, movement_id, amount_cents) select $1, id, $4 from m`,
      [env.userId, crd, st, cents, comp, desc, `mig|card|${n}`]);
    await mig(mar.id, '2026-03-01', 'VIAGEM', -169347, 1);
    await mig(mar.id, '2026-03-01', 'VIA ECONOMIA ATACADICAXIAS DO SULBRA', -43207, 2);
    await mig(mar.id, '2026-03-01', 'Azul Seguros 02/10', -15208, 3);   // planilha arredondou 1 centavo
    await mig(abr.id, '2026-04-01', 'Azul Seguros 03/10', -15207, 4);

    const ofItemId = await inTx(env, async ctx => saveItem(ctx, await fetchItem(api.client, ITEM)));
    const [it] = await listItems(env.ctx);
    await inTx(env, ctx => linkAccount(ctx, it.accounts[0].id, { cardId: crd }, '2026-01-01'));
    const f = await fetchUpdates(env.ctx, api.client, ofItemId);
    const r = await inTx(env, ctx => applyUpdates(ctx, f, { autoCommit: true }));
    expect(r.committed).toEqual([]);   // busca de histórico: sempre revisão
    const rows = (await Promise.all(r.batches.map(id => batchRows(env.ctx, id)))).flat();
    for (const id of ['m1', 'm2', 'm3']) {
      expect(rows.find(x => x.external_id === id)).toMatchObject({ status: 'POSSIBLE_DUPLICATE', action: 'LINK' });
      expect(rows.find(x => x.external_id === id)!.message).toMatch(/planilha/);
    }
    expect(rows.find(x => x.external_id === 'm4')).toMatchObject({ status: 'NEW', action: 'IMPORT' });

    for (const id of r.batches) await inTx(env, ctx => commitBatch(ctx, id));
    expect(await count(env, 'card_id=$1', [crd])).toBe(4 + 1);            // só a compra nova entrou
    expect(await count(env, `card_id=$1 and source='INSTALLMENT'`, [crd])).toBe(0);   // parcela vinculada não projeta as próximas
    expect(await count(env, `card_id=$1 and statement_id=$2 and amount_cents=-15207`, [crd, mar.id])).toBe(1);   // valor do banco
    const again = await fetchUpdates(env.ctx, api.client, ofItemId);
    expect((await inTx(env, ctx => applyUpdates(ctx, again))).batches).toHaveLength(0);
  });
});
