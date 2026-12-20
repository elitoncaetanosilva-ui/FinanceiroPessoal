/**
 * Open Finance (Pluggy): conexões, ligação conta do banco ↔ conta/cartão do app e sincronização.
 *
 * A sincronização NÃO grava movimentos direto: cria lotes de importação (prévia) que passam pelo mesmo
 * pipeline dos arquivos — deduplicação, classificação, revisão e confirmação (docs/IMPORTACAO.md).
 *
 * As chamadas de rede ficam fora das transações: `fetchItem`/`fetchUpdates` buscam (só leitura no banco),
 * `saveItem`/`applyUpdates` gravam (dentro de `writeTx`).
 */
import { createHash } from 'node:crypto';
import { addDays, isISODate, today, type ISODate } from '@/lib/dates';
import { norm } from '@/lib/text';
import { audit } from '../domain/audit';
import type { Ctx } from '../domain/types';
import { DomainError } from '../domain/types';
import { buildChunks, isPendingTx, PENDING_KEY_PREFIX, pluggy, pluggyDate, pluggyKind } from '../import/importers/pluggy';
import { canAutoCommit, commitBatch, createBatchFromParsed } from '../import/pipeline';
import type { PluggyAccount, PluggyBill, PluggyClient, PluggyItem, PluggyTransaction } from './pluggy-client';

/** Janela de sobreposição em relação ao último lote: o banco às vezes confirma transações com atraso. */
export const OVERLAP_DAYS = 15;
/** Sem nada importado antes: quanto do histórico trazer por padrão. */
export const DEFAULT_HISTORY_DAYS = 90;

const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '').replace(/^0+/, '');

export interface OfItemView {
  id: string; item_id: string; connector_name: string | null; status: string | null; last_sync_at: Date | null; last_error: string | null;
  data_updated_at: Date | null; accounts: OfAccountView[];
}
export interface OfAccountView {
  id: string; external_id: string; kind: 'ACCOUNT' | 'CARD'; name: string; number: string | null; balance_cents: number | null;
  account_id: string | null; card_id: string | null; sync_from: ISODate | null; holder_name: string | null;
}

export async function listItems(ctx: Ctx): Promise<OfItemView[]> {
  const items = await ctx.q.query<Omit<OfItemView, 'accounts'>>(
    'select id, item_id, connector_name, status, last_sync_at, last_error, data_updated_at from of_items where user_id=$1 order by created_at', [ctx.userId]);
  const accs = await ctx.q.query<OfAccountView & { of_item_id: string }>(
    `select o.id, o.of_item_id, o.external_id, o.kind, o.name, o.number, o.balance_cents, o.account_id, o.card_id, o.sync_from,
       coalesce(a.name, c.name) as holder_name
     from of_accounts o left join accounts a on a.id=o.account_id left join credit_cards c on c.id=o.card_id
     where o.user_id=$1 order by o.kind, o.name`, [ctx.userId]);
  return items.map(i => ({ ...i, accounts: accs.filter(a => a.of_item_id === i.id) }));
}

// ---------------------------------------------------------------------
// Conexões
// ---------------------------------------------------------------------
export function normalizeItemId(raw: string) {
  const id = raw.trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new DomainError('Id do item inválido: copie o "Item ID" do Pluggy (formato xxxxxxxx-xxxx-…).');
  return id.toLowerCase();
}

export async function fetchItem(client: PluggyClient, itemId: string) {
  const item = await client.getItem(itemId);
  const accounts = await client.listAccounts(itemId);
  return { item, accounts };
}

/** Grava/atualiza a conexão e suas contas; liga sozinho o que casar com uma conta/cartão do app. */
export async function saveItem(ctx: Ctx, data: { item: PluggyItem; accounts: PluggyAccount[] }): Promise<string> {
  const { item, accounts } = data;
  const r = await ctx.q.query<{ id: string }>(
    `insert into of_items(user_id, provider, item_id, connector_name, status, data_updated_at) values ($1,'PLUGGY',$2,$3,$4,$5)
     on conflict (user_id, provider, item_id) do update set connector_name=excluded.connector_name, status=excluded.status,
       data_updated_at=coalesce(excluded.data_updated_at, of_items.data_updated_at)
     returning id`, [ctx.userId, item.id, item.connector?.name ?? null, item.status ?? null, item.lastUpdatedAt ?? null]);
  const ofItemId = r[0].id;
  await upsertAccounts(ctx, ofItemId, accounts, item.connector?.name ?? null, false);
  return ofItemId;
}

/**
 * Grava as contas/cartões do item e tenta ligar os que não estão ligados a uma conta/cartão do app.
 * `onlyNew`: liga sozinho só as contas que aparecem agora pela primeira vez (na sincronização, uma conta que você
 * deixou "não sincronizar" continua assim).
 */
async function upsertAccounts(ctx: Ctx, ofItemId: string, accounts: PluggyAccount[], institution: string | null, onlyNew: boolean) {
  for (const a of accounts) {
    const kind = pluggyKind(a);
    const balance = a.balance != null ? Math.round(a.balance * 100) * (kind === 'CARD' ? -1 : 1) : null;
    const existed = (await ctx.q.query('select 1 from of_accounts where user_id=$1 and external_id=$2', [ctx.userId, a.id]))[0];
    const saved = await ctx.q.query<{ id: string; account_id: string | null; card_id: string | null }>(
      `insert into of_accounts(user_id, of_item_id, external_id, kind, name, number, balance_cents) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (user_id, external_id) do update set of_item_id=excluded.of_item_id, name=excluded.name, number=excluded.number,
         balance_cents=excluded.balance_cents, updated_at=now()
       returning id, account_id, card_id`,
      [ctx.userId, ofItemId, a.id, kind, (a.marketingName || a.name || 'Conta').slice(0, 120), a.number ?? null, balance]);
    const s = saved[0];
    if (s.account_id || s.card_id || (onlyNew && existed)) continue;
    const guess = await guessHolder(ctx, kind, a.number ?? null, institution);
    if (guess) await linkAccount(ctx, s.id, guess);
  }
}

async function guessHolder(ctx: Ctx, kind: 'ACCOUNT' | 'CARD', number: string | null, institution: string | null) {
  const taken = await ctx.q.query<{ account_id: string | null; card_id: string | null }>(
    'select account_id, card_id from of_accounts where user_id=$1 and (account_id is not null or card_id is not null)', [ctx.userId]);
  if (kind === 'ACCOUNT') {
    const num = digits(number);
    if (!num) return null;
    const accs = await ctx.q.query<{ id: string; number: string | null }>('select id, number from accounts where user_id=$1 and is_active', [ctx.userId]);
    const hit = accs.filter(a => digits(a.number) && (digits(a.number) === num || num.endsWith(digits(a.number)) || digits(a.number).endsWith(num)))
      .filter(a => !taken.some(t => t.account_id === a.id));
    return hit.length === 1 ? { accountId: hit[0].id } : null;
  }
  const l4 = (number ?? '').replace(/\D/g, '').slice(-4);
  const cards = await ctx.q.query<{ id: string; last4: string | null; extra_last4: string[]; institution: string | null }>(
    `select c.id, c.last4, c.extra_last4, i.name as institution from credit_cards c left join institutions i on i.id=c.institution_id
     where c.user_id=$1 and c.is_active`, [ctx.userId]);
  const free = cards.filter(c => !taken.some(t => t.card_id === c.id));
  let hit = l4 ? free.filter(c => c.last4 === l4 || c.extra_last4.includes(l4)) : [];
  if (!hit.length && institution) hit = free.filter(c => c.institution && norm(institution).includes(norm(c.institution).split(' ')[0]));
  return hit.length === 1 ? { cardId: hit[0].id } : null;
}

/**
 * Data sugerida para começar: dia seguinte ao último lançamento realizado do portador; sem nenhum, o dia seguinte
 * ao saldo inicial da conta; sem isso, 90 dias atrás.
 */
export async function suggestedSyncFrom(ctx: Ctx, holder: { accountId?: string | null; cardId?: string | null }): Promise<ISODate> {
  const col = holder.accountId ? 'account_id' : 'card_id';
  const id = holder.accountId ?? holder.cardId;
  const r = await ctx.q.query<{ d: ISODate | null }>(
    `select max(date) as d from movements where user_id=$1 and ${col}=$2 and deleted_at is null and status='REALIZED'`, [ctx.userId, id]);
  if (r[0]?.d) return addDays(r[0].d, 1);
  if (holder.accountId) {
    const a = await ctx.q.query<{ d: ISODate | null }>('select opening_balance_date as d from accounts where id=$1 and user_id=$2', [holder.accountId, ctx.userId]);
    if (a[0]?.d) return addDays(a[0].d, 1);
  }
  return addDays(today(), -DEFAULT_HISTORY_DAYS);
}

/** Liga (ou desliga, com holder vazio) uma conta do banco a uma conta/cartão do app. */
export async function linkAccount(ctx: Ctx, ofAccountId: string, holder: { accountId?: string | null; cardId?: string | null }, syncFrom?: ISODate | null) {
  const o = (await ctx.q.query<{ id: string; kind: string; name: string }>('select id, kind, name from of_accounts where id=$1 and user_id=$2', [ofAccountId, ctx.userId]))[0];
  if (!o) throw new DomainError('Conta do banco não encontrada.');
  const accountId = holder.accountId || null, cardId = holder.cardId || null;
  if (accountId && o.kind !== 'ACCOUNT') throw new DomainError('Um cartão do banco só pode ser ligado a um cartão do app.');
  if (cardId && o.kind !== 'CARD') throw new DomainError('Uma conta do banco só pode ser ligada a uma conta do app.');
  if (accountId && !(await ctx.q.query('select 1 from accounts where id=$1 and user_id=$2', [accountId, ctx.userId]))[0]) throw new DomainError('Conta inválida.');
  if (cardId && !(await ctx.q.query('select 1 from credit_cards where id=$1 and user_id=$2', [cardId, ctx.userId]))[0]) throw new DomainError('Cartão inválido.');
  if (accountId || cardId) {
    const dup = await ctx.q.query('select 1 from of_accounts where user_id=$1 and id<>$2 and (account_id=$3 or card_id=$4)', [ctx.userId, ofAccountId, accountId, cardId]);
    if (dup[0]) throw new DomainError('Essa conta/cartão do app já está ligada a outra conta do banco.');
  }
  if (syncFrom != null && !isISODate(syncFrom)) throw new DomainError('Data inicial inválida.');
  const from = accountId || cardId ? syncFrom ?? await suggestedSyncFrom(ctx, { accountId, cardId }) : null;
  await ctx.q.query('update of_accounts set account_id=$2, card_id=$3, sync_from=$4, backfill=$5, updated_at=now() where id=$1', [ofAccountId, accountId, cardId, from, Boolean(accountId || cardId)]);
  await audit(ctx, 'of_account', ofAccountId, 'UPDATE', { field: 'ligada a', old: null, new: accountId ?? cardId ?? 'nenhuma' }, { name: o.name });
}

export async function removeItem(ctx: Ctx, ofItemId: string) {
  const r = await ctx.q.query('delete from of_items where id=$1 and user_id=$2 returning id', [ofItemId, ctx.userId]);
  if (!r[0]) throw new DomainError('Conexão não encontrada.');
}

// ---------------------------------------------------------------------
// Sincronização
// ---------------------------------------------------------------------
interface LinkedAccount {
  id: string; external_id: string; name: string; kind: 'ACCOUNT' | 'CARD'; account_id: string | null; card_id: string | null; sync_from: ISODate | null;
  backfill: boolean;
}

export interface FetchedAccount { link: LinkedAccount; account: PluggyAccount | null; from: ISODate; transactions: PluggyTransaction[]; bills: PluggyBill[] }
export interface FetchedUpdates {
  ofItemId: string; item: PluggyItem | null; institution: string | null; accounts: FetchedAccount[];
  /** Todas as contas que o banco devolve agora — inclusive as novas (ex.: outro banco que entrou numa conexão do Meu Pluggy). */
  remote?: PluggyAccount[];
  error?: string;
}

/** A partir de quando buscar: último lote do Pluggy confirmado (menos a sobreposição) ou a data escolhida ao ligar. */
async function windowStart(ctx: Ctx, l: LinkedAccount): Promise<ISODate> {
  const col = l.account_id ? 'account_id' : 'card_id';
  const r = await ctx.q.query<{ d: ISODate | null }>(
    `select max(ir.date) as d from import_rows ir join import_batches b on b.id=ir.batch_id
     where b.user_id=$1 and b.importer_id=$2 and b.status='COMMITTED' and b.${col}=$3`, [ctx.userId, pluggy.id, l.account_id ?? l.card_id]);
  const base = l.sync_from ?? addDays(today(), -DEFAULT_HISTORY_DAYS);
  if (!r[0]?.d || l.backfill) return base;   // histórico completo: primeira vez ou data inicial salva de novo
  const from = addDays(r[0].d, -OVERLAP_DAYS);
  return from > base ? from : base;
}

/** Busca no Pluggy as transações das contas ligadas (rede; só leitura no banco). */
export async function fetchUpdates(ctx: Ctx, client: PluggyClient, ofItemId: string): Promise<FetchedUpdates> {
  const it = (await ctx.q.query<{ id: string; item_id: string; connector_name: string | null }>(
    'select id, item_id, connector_name from of_items where id=$1 and user_id=$2', [ofItemId, ctx.userId]))[0];
  if (!it) throw new DomainError('Conexão não encontrada.');
  const links = await ctx.q.query<LinkedAccount>(
    `select id, external_id, name, kind, account_id, card_id, sync_from, backfill from of_accounts
     where of_item_id=$1 and user_id=$2 and (account_id is not null or card_id is not null)`, [ofItemId, ctx.userId]);
  try {
    const item = await client.getItem(it.item_id);
    const remote = await client.listAccounts(it.item_id);
    const accounts: FetchedAccount[] = [];
    for (const l of links) {
      const from = await windowStart(ctx, l);
      const transactions = await client.listTransactions(l.external_id, from, today());
      const bills = l.kind === 'CARD' ? await client.listBills(l.external_id) : [];
      accounts.push({ link: l, account: remote.find(a => a.id === l.external_id) ?? null, from, transactions, bills });
    }
    return { ofItemId, item, institution: item.connector?.name ?? it.connector_name, accounts, remote };
  } catch (e) {
    if (e instanceof DomainError) return { ofItemId, item: null, institution: it.connector_name, accounts: [], error: e.message };
    throw e;
  }
}

/** O que aconteceu com as transações de cada conta numa sincronização (para entender um "nada novo"). */
export interface SyncAccountReport {
  name: string; kind: 'ACCOUNT' | 'CARD'; from: ISODate;
  fetched: number;        // devolvidas pelo Pluggy no período
  pending: number;        // ainda pendentes no banco (entram quando confirmadas)
  known: number;          // já trazidas antes (lote em revisão ou confirmado)
  beforeWindow: number;   // anteriores à data inicial
  added: number;          // novas, nos lotes criados agora
  first: ISODate | null; last: ISODate | null;   // datas extremas do que veio do Pluggy
  /** Cartão: compras pendentes trazidas antes que o banco não devolve mais (canceladas, ou confirmadas com outro id ainda em revisão). */
  vanished?: number;
}
export interface SyncResult {
  batches: string[]; newRows: number; report: SyncAccountReport[]; dataUpdatedAt?: string | null; error?: string;
  /** com `autoCommit`: lotes confirmados sozinhos (os demais ficam em revisão) */
  committed?: string[];
}

/**
 * Grava o que veio do Pluggy como lotes em revisão (um por conta; no cartão, um por fatura).
 * Linhas já trazidas antes (lote confirmado ou ainda em revisão) ficam de fora — inclusive as que você
 * decidiu "não importar": elas não voltam a cada sincronização. Desfazer um lote permite trazê-las de novo.
 *
 * `autoCommit` (rotina diária): confirma sozinho o lote que não tem decisão a tomar (`canAutoCommit`). Busca de
 * histórico (data inicial salva de novo) nunca é confirmada sozinha: fica em revisão.
 */
export async function applyUpdates(ctx: Ctx, f: FetchedUpdates, opts: { autoCommit?: boolean } = {}): Promise<SyncResult> {
  const own = await ctx.q.query('select 1 from of_items where id=$1 and user_id=$2', [f.ofItemId, ctx.userId]);
  if (!own[0]) throw new DomainError('Conexão não encontrada.');
  if (f.error) {
    await ctx.q.query('update of_items set last_error=$2, last_sync_at=now() where id=$1', [f.ofItemId, f.error]);
    return { batches: [], newRows: 0, report: [], error: f.error };
  }
  // contas que apareceram na conexão depois de ela ser criada passam a aparecer na tela (e as que casarem, já ligadas)
  if (f.remote) await upsertAccounts(ctx, f.ofItemId, f.remote, f.institution, true);
  const batches: string[] = [];
  const committed: string[] = [];
  const report: SyncAccountReport[] = [];
  let newRows = 0;
  for (const a of f.accounts) {
    const { link } = a;
    const col = link.account_id ? 'account_id' : 'card_id';
    const holderId = link.account_id ?? link.card_id;
    // a conta pode ter sido religada entre a busca e a gravação
    const still = await ctx.q.query(`select 1 from of_accounts where id=$1 and ${col}=$2`, [link.id, holderId]);
    if (!still[0]) continue;
    if (link.backfill) await ctx.q.query('update of_accounts set backfill=false where id=$1', [link.id]);
    if (a.account) {
      const bal = a.account.balance != null ? Math.round(a.account.balance * 100) * (link.kind === 'CARD' ? -1 : 1) : null;
      await ctx.q.query('update of_accounts set balance_cents=$2, name=$3, number=$4, updated_at=now() where id=$1',
        [link.id, bal, (a.account.marketingName || a.account.name || link.name).slice(0, 120), a.account.number ?? null]);
    }
    const ids = a.transactions.map(t => t.id);
    const known = new Set((await ctx.q.query<{ external_id: string }>(
      `select ir.external_id from import_rows ir join import_batches b on b.id=ir.batch_id
       where b.user_id=$1 and b.importer_id=$2 and b.status in ('DRAFT','COMMITTED') and b.${col}=$3 and ir.external_id = any($4::text[])`,
      [ctx.userId, pluggy.id, holderId, ids])).map(r => r.external_id));
    const fresh = a.transactions.filter(t => !known.has(t.id) && (pluggyDate(t.date) ?? '') >= a.from);
    const dates = a.transactions.map(t => pluggyDate(t.date)).filter((d): d is ISODate => !!d).sort();
    const rep: SyncAccountReport = {
      name: link.name, kind: link.kind, from: a.from, fetched: a.transactions.length,
      pending: fresh.filter(isPendingTx).length,
      known: a.transactions.filter(t => known.has(t.id)).length,
      beforeWindow: a.transactions.filter(t => !known.has(t.id) && (pluggyDate(t.date) ?? '') < a.from).length,
      added: 0, first: dates[0] ?? null, last: dates[dates.length - 1] ?? null,
    };
    report.push(rep);
    const account = a.account ?? { id: link.external_id, type: link.kind === 'CARD' ? 'CREDIT' : 'BANK', name: link.name };
    for (const chunk of buildChunks(account, fresh, a.bills, f.institution ?? 'Open Finance', dates[dates.length - 1] ?? null)) {
      const real = chunk.parsed.rows.filter(r => !r.error);
      if (!real.length) continue;
      const sha = createHash('sha256').update(real.map(r => r.externalId).sort().join(',')).digest('hex');
      const label = chunk.dueDate ? `fatura ${chunk.dueDate.slice(5, 7)}/${chunk.dueDate.slice(0, 4)}` : `até ${(chunk.parsed.period.end ?? '').split('-').reverse().join('/')}`;
      const id = await createBatchFromParsed(ctx, chunk.parsed, { name: `Open Finance · ${link.name} · ${label}`, sha256: sha, size: real.length },
        { accountId: link.account_id, cardId: link.card_id });
      if (link.kind === 'CARD') await keepDistinctFromLivePending(ctx, id, ids);
      batches.push(id);
      if (opts.autoCommit && !link.backfill && (await canAutoCommit(ctx, id)).ok) {
        await commitBatch(ctx, id);
        committed.push(id);
      }
      newRows += real.length;
      rep.added += real.length;
    }
    if (link.kind === 'CARD') {
      const gone = await ctx.q.query<{ n: number }>(
        `select count(*)::int as n from movements where user_id=$1 and card_id=$2 and deleted_at is null and status='REALIZED'
           and dedup_key like $3 and date >= $4 and not (external_id = any($5::text[]))`,
        [ctx.userId, link.card_id, `${PENDING_KEY_PREFIX}|%`, a.from, ids]);
      if (gone[0]?.n) rep.vanished = gone[0].n;
    }
  }
  return { ...(await finishSync(ctx, f, batches, newRows, report)), ...(opts.autoCommit ? { committed } : {}) };
}

/**
 * Uma compra confirmada só substitui uma pendente trazida antes se o banco não devolve mais a pendente
 * (o id mudou ao confirmar). Pendente ainda viva = outra compra de mesmo valor em dia próximo → entra como nova.
 */
async function keepDistinctFromLivePending(ctx: Ctx, batchId: string, liveIds: string[]) {
  const wrong = await ctx.q.query<{ id: string }>(
    `update import_rows ir set status='NEW', action='IMPORT', matched_movement_id=null, message=null
     from movements m
     where ir.batch_id=$1 and ir.status='POSSIBLE_DUPLICATE' and m.id=ir.matched_movement_id
       and m.dedup_key like $2 and m.external_id = any($3::text[])
     returning ir.id`, [batchId, `${PENDING_KEY_PREFIX}|%`, liveIds]);
  if (!wrong.length) return;
  await ctx.q.query(
    `update import_batches set stats = stats || jsonb_build_object('new', coalesce((stats->>'new')::int, 0) + $2::int,
       'possible', greatest(coalesce((stats->>'possible')::int, 0) - $2::int, 0)) where id=$1`, [batchId, wrong.length]);
}

async function finishSync(ctx: Ctx, f: FetchedUpdates, batches: string[], newRows: number, report: SyncAccountReport[]): Promise<SyncResult> {
  const dataUpdatedAt = f.item?.lastUpdatedAt ?? null;
  await ctx.q.query('update of_items set status=coalesce($2, status), data_updated_at=coalesce($3::timestamptz, data_updated_at), last_sync_at=now(), last_error=null where id=$1',
    [f.ofItemId, f.item?.status ?? null, dataUpdatedAt]);
  return { batches, newRows, report, dataUpdatedAt };
}

