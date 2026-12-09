'use client';
import Link from 'next/link';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { syncItemAction } from '@/app/actions/openfinance';
import { Button } from '@/components/ui';

/** Sincroniza uma conexão e mostra os lotes criados (para revisar em Importações). */
export default function SyncButton({ ofItemId, disabled }: { ofItemId: string; disabled?: boolean }) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string; batches?: string[] } | null>(null);
  const router = useRouter();
  return (
    <div className="space-y-2">
      <Button type="button" size="sm" disabled={pending || disabled} onClick={() => start(async () => {
        const r = await syncItemAction(ofItemId);
        setMsg(r.ok ? { ok: true, text: r.message ?? '', batches: r.data?.batches } : { ok: false, text: r.error });
        router.refresh();
      })}>{pending ? 'Buscando no banco…' : 'Sincronizar agora'}</Button>
      {msg && (
        <div className={msg.ok ? 'rounded-xl bg-primary-soft px-3 py-2 text-sm text-primary' : 'rounded-xl px-3 py-2 text-sm text-danger'}>
          <p>{msg.text}</p>
          {msg.batches?.length === 1 && <Link className="underline" href={`/importacoes/${msg.batches[0]}`}>Revisar agora ›</Link>}
          {(msg.batches?.length ?? 0) > 1 && <Link className="underline" href="/importacoes">Revisar em Importações ›</Link>}
        </div>
      )}
    </div>
  );
}
