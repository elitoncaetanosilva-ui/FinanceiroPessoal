'use client';
import Link from 'next/link';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { syncItemAction } from '@/app/actions/openfinance';
import { Button } from '@/components/ui';
import type { SyncAccountReport } from '@/server/openfinance/sync';

const br = (d: string | null) => (d ? d.split('-').reverse().join('/') : '—');

/** Uma linha por conta: o que veio do Pluggy e por que ficou de fora. */
function reportLine(r: SyncAccountReport) {
  if (!r.fetched) return `${r.name}: o Pluggy não devolveu nenhuma transação desde ${br(r.from)}.`;
  const parts = [`${r.fetched} recebida(s) do Pluggy (${br(r.first)} a ${br(r.last)})`];
  if (r.added) parts.push(`${r.added} nova(s)`);
  if (r.known) parts.push(`${r.known} já trazida(s) antes`);
  if (r.beforeWindow) parts.push(`${r.beforeWindow} antes de ${br(r.from)}`);
  if (r.pending) parts.push(r.kind === 'CARD' ? `${r.pending} ainda pendente(s) no banco (já incluída(s) na fatura)` : `${r.pending} pendente(s) no banco`);
  if (r.vanished) parts.push(`${r.vanished} compra(s) pendente(s) trazida(s) antes não aparece(m) mais no banco — confira se foram canceladas`);
  return `${r.name}: ${parts.join(' · ')}.`;
}

/** Sincroniza uma conexão e mostra os lotes criados (para revisar em Importações). */
export default function SyncButton({ ofItemId, disabled }: { ofItemId: string; disabled?: boolean }) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string; batches?: string[]; report?: SyncAccountReport[] } | null>(null);
  const router = useRouter();
  return (
    <div className="space-y-2">
      <Button type="button" size="sm" disabled={pending || disabled} onClick={() => start(async () => {
        const r = await syncItemAction(ofItemId);
        setMsg(r.ok ? { ok: true, text: r.message ?? '', batches: r.data?.batches, report: r.data?.report } : { ok: false, text: r.error });
        router.refresh();
      })}>{pending ? 'Buscando no banco…' : 'Sincronizar agora'}</Button>
      {msg && (
        <div className={msg.ok ? 'rounded-xl bg-primary-soft px-3 py-2 text-sm text-primary' : 'rounded-xl px-3 py-2 text-sm text-danger'}>
          <p>{msg.text}</p>
          {msg.report?.length ? <ul className="mt-1 space-y-0.5 text-xs">{msg.report.map(r => <li key={r.name}>• {reportLine(r)}</li>)}</ul> : null}
          {msg.batches?.length === 1 && <Link className="underline" href={`/importacoes/${msg.batches[0]}`}>Revisar agora ›</Link>}
          {(msg.batches?.length ?? 0) > 1 && <Link className="underline" href="/importacoes">Revisar em Importações ›</Link>}
        </div>
      )}
    </div>
  );
}
