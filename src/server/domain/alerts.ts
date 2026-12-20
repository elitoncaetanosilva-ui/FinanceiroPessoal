/**
 * Avisos do Início: o que precisa de você para o app continuar se atualizando sozinho.
 * - lotes de importação esperando revisão (possível duplicado, pagamento sem cartão, busca de histórico);
 * - conexão do Open Finance com erro, sem sincronizar (rotina diária parada) ou com dados velhos no Pluggy.
 */
import type { Ctx } from './types';

export const SYNC_STALE_HOURS = 36;      // a rotina roda uma vez por dia
export const DATA_STALE_HOURS = 72;      // o Meu Pluggy atualiza com o banco cerca de uma vez por dia

export interface SyncAlert { itemId: string; name: string; message: string }
export interface Alerts { reviewBatches: number; sync: SyncAlert[] }

export async function homeAlerts(ctx: Ctx, now = new Date()): Promise<Alerts> {
  const [b, items] = await Promise.all([
    ctx.q.query<{ n: number }>(`select count(*)::int as n from import_batches where user_id=$1 and status='DRAFT'`, [ctx.userId]),
    ctx.q.query<{ id: string; connector_name: string | null; last_sync_at: Date | string | null; data_updated_at: Date | string | null; last_error: string | null }>(
      `select id, connector_name, last_sync_at, data_updated_at, last_error from of_items i where user_id=$1
         and exists (select 1 from of_accounts a where a.of_item_id=i.id and (a.account_id is not null or a.card_id is not null))`,
      [ctx.userId]),
  ]);
  const hoursSince = (d: Date | string | null) => (d ? (now.getTime() - new Date(d).getTime()) / 3_600_000 : Infinity);
  const sync: SyncAlert[] = [];
  for (const it of items) {
    const name = it.connector_name ?? 'Open Finance';
    if (it.last_error) sync.push({ itemId: it.id, name, message: `erro na última sincronização: ${it.last_error}` });
    else if (hoursSince(it.last_sync_at) > SYNC_STALE_HOURS) sync.push({ itemId: it.id, name, message: 'a rotina diária não sincroniza desde ' + fmt(it.last_sync_at) });
    else if (hoursSince(it.data_updated_at) > DATA_STALE_HOURS) sync.push({ itemId: it.id, name, message: `o banco não manda dados novos ao Pluggy desde ${fmt(it.data_updated_at)}: abra o Meu Pluggy (my.pluggy.ai) e atualize ou renove a conexão` });
  }
  return { reviewBatches: b[0].n, sync };
}

const fmt = (d: Date | string | null) => (d ? new Date(d).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : 'nunca');
