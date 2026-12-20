import { NextResponse } from 'next/server';
import { getDb } from '@/server/db';
import { autoRealizeInstallments } from '@/server/domain/movements';
import { generateAll } from '@/server/domain/recurring';
import { pluggyConfigured, pluggyFromEnv } from '@/server/openfinance/pluggy-client';
import { applyUpdates, fetchUpdates } from '@/server/openfinance/sync';

export const dynamic = 'force-dynamic';

/**
 * Vercel Cron (diário): estende o horizonte das recorrências, realiza parcelas de faturas fechadas e,
 * com o Pluggy configurado, sincroniza as conexões e pede dados novos ao banco. Lotes sem decisão a tomar são
 * confirmados sozinhos; os que têm possível duplicado (ou pagamento sem cartão) ficam em revisão.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return NextResponse.json({ error: 'não autorizado' }, { status: 401 });
  const db = await getDb();
  const users = await db.query<{ id: string }>('select id from users');
  const out: Record<string, number> = {};
  for (const u of users) {
    out[u.id] = await db.tx(async q => {
      const ctx = { q, userId: u.id };
      await autoRealizeInstallments(ctx);
      return generateAll(ctx);
    });
  }
  const openFinance: Record<string, { rows: number; committed: number; review: number } | string> = {};
  if (pluggyConfigured()) {
    const client = pluggyFromEnv();
    const items = await db.query<{ id: string; user_id: string; item_id: string }>('select id, user_id, item_id from of_items');
    for (const it of items) {
      try {
        const fetched = await fetchUpdates({ q: db, userId: it.user_id }, client, it.id);
        const r = await db.tx(q => applyUpdates({ q, userId: it.user_id }, fetched, { autoCommit: true }));
        const committed = r.committed?.length ?? 0;
        openFinance[it.id] = r.error ?? { rows: r.newRows, committed, review: r.batches.length - committed };
        await client.updateItem(it.item_id).catch(() => null);   // dados novos para a próxima rodada
      } catch (e) {
        console.error('open finance', it.id, e);
        openFinance[it.id] = 'erro';
      }
    }
  }
  return NextResponse.json({ ok: true, generated: out, openFinance });
}
