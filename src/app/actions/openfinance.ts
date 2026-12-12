'use server';
import { revalidatePath } from 'next/cache';
import { isISODate } from '@/lib/dates';
import { readCtx, safe, writeTx, type ActionResult } from '@/server/context';
import { DomainError } from '@/server/domain/types';
import { pluggyFromEnv } from '@/server/openfinance/pluggy-client';
import * as OF from '@/server/openfinance/sync';

const PAGE = '/configuracoes/open-finance';
const done = () => revalidatePath('/', 'layout');

/** Conecta um item do Pluggy pelo id (criado no Meu Pluggy ou no Pluggy Connect). Rede fora da transação. */
export async function addItemAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const r = await safe(async () => {
    await readCtx();   // exige sessão antes de chamar o Pluggy
    const itemId = OF.normalizeItemId(String(fd.get('item_id') ?? ''));
    const data = await OF.fetchItem(pluggyFromEnv(), itemId);
    return writeTx(ctx => OF.saveItem(ctx, data));
  }, 'Conexão adicionada. Confira as contas ligadas abaixo e sincronize.');
  done();
  return r;
}

export async function linkAccountAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const id = String(fd.get('of_account_id') ?? '');
  const holder = String(fd.get('holder') ?? '');
  const from = String(fd.get('sync_from') ?? '').trim();
  const [k, hid] = holder.split(':');
  const r = await safe(async () => {
    if (from && !isISODate(from)) throw new DomainError('Data inicial inválida.');
    await writeTx(ctx => OF.linkAccount(ctx, id, { accountId: k === 'a' ? hid : null, cardId: k === 'c' ? hid : null }, from || null));
  }, holder ? 'Ligação salva.' : 'Conta desligada.');
  done();
  return r;
}

export async function syncItemAction(ofItemId: string): Promise<ActionResult<OF.SyncResult>> {
  const r = await safe(async () => {
    const ctx = await readCtx();
    const fetched = await OF.fetchUpdates(ctx, pluggyFromEnv(), ofItemId);
    const res = await writeTx(c => OF.applyUpdates(c, fetched));
    if (res.error) throw new DomainError(res.error);
    return res;
  });
  done();
  if (r.ok) r.message = r.data!.batches.length
    ? `${r.data!.newRows} lançamento(s) novo(s) em ${r.data!.batches.length} lote(s) para revisar em Importações.`
    : 'Nada novo no banco.';
  return r;
}

/** Pede ao Pluggy para buscar dados novos no banco (assíncrono: sincronize de novo em alguns minutos). */
export async function refreshItemAction(ofItemId: string): Promise<ActionResult> {
  const r = await safe(async () => {
    const ctx = await readCtx();
    const it = (await ctx.q.query<{ item_id: string }>('select item_id from of_items where id=$1 and user_id=$2', [ofItemId, ctx.userId]))[0];
    if (!it) throw new DomainError('Conexão não encontrada.');
    const item = await pluggyFromEnv().updateItem(it.item_id).catch((e: unknown) => {
      if (e instanceof DomainError && /MeuPluggy|cant be updated|can't be updated/i.test(e.message)) {
        throw new DomainError('Conexões do Meu Pluggy são atualizadas pelo próprio Meu Pluggy: abra my.pluggy.ai, atualize a conexão do banco lá e depois toque em "Sincronizar agora" aqui.');
      }
      throw e;
    });
    await writeTx(c => c.q.query('update of_items set status=$3 where id=$1 and user_id=$2', [ofItemId, c.userId, item.status ?? null]));
  }, 'Atualização pedida ao banco. Sincronize de novo em alguns minutos.');
  revalidatePath(PAGE);
  return r;
}

export async function removeItemAction(ofItemId: string): Promise<ActionResult> {
  const r = await safe(() => writeTx(ctx => OF.removeItem(ctx, ofItemId)), 'Conexão removida (os lançamentos já importados continuam).');
  done();
  return r;
}
