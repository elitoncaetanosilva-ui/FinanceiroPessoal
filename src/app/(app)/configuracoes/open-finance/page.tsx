import { addItemAction, linkAccountAction, refreshItemAction, removeItemAction } from '@/app/actions/openfinance';
import { ActionButton, ActionForm } from '@/components/forms';
import SyncButton from '@/components/openfinance/SyncButton';
import { Badge, Card, CardTitle, Field, Money, PageHeader, inputClass } from '@/components/ui';
import { fmtDate } from '@/lib/dates';
import { readCtx } from '@/server/context';
import { listAccounts, listCards } from '@/server/domain/catalog';
import { pluggyConfigured } from '@/server/openfinance/pluggy-client';
import { listItems } from '@/server/openfinance/sync';

export const metadata = { title: 'Open Finance' };

const STATUS: Record<string, { label: string; tone: 'income' | 'warning' | 'danger' | 'neutral' }> = {
  UPDATED: { label: 'atualizado', tone: 'income' }, UPDATING: { label: 'atualizando', tone: 'warning' },
  LOGIN_ERROR: { label: 'precisa reconectar', tone: 'danger' }, OUTDATED: { label: 'desatualizado', tone: 'warning' },
  WAITING_USER_INPUT: { label: 'aguardando você', tone: 'warning' },
};

export default async function OpenFinance() {
  const ctx = await readCtx();
  const [items, accounts, cards] = await Promise.all([listItems(ctx), listAccounts(ctx, true), listCards(ctx, true)]);
  const configured = pluggyConfigured();
  const fmtWhen = (d: Date | null) => (d ? new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }) : 'nunca');

  return (
    <div className="max-w-2xl space-y-4">
      <PageHeader title="Open Finance (Pluggy)" back="/configuracoes"
        subtitle="Traz os lançamentos do banco sem arquivo, pela mesma deduplicação das importações: nada duplica." />

      {!configured && (
        <Card>
          <CardTitle>Configuração pendente</CardTitle>
          <ol className="list-decimal space-y-1 pl-5 text-sm">
            <li>Crie uma conta em <b>dashboard.pluggy.ai</b> e copie o <b>Client ID</b> e o <b>Client Secret</b>.</li>
            <li>Na Vercel (Settings → Environment Variables), crie <code>PLUGGY_CLIENT_ID</code> e <code>PLUGGY_CLIENT_SECRET</code> e faça um novo deploy.</li>
            <li>Conecte seus bancos no <b>Meu Pluggy</b> (my.pluggy.ai) — uso pessoal, via Open Finance — e copie o <b>Item ID</b> de cada conexão.</li>
          </ol>
        </Card>
      )}

      <Card>
        <CardTitle>Adicionar conexão</CardTitle>
        <ActionForm action={addItemAction} submit="Conectar" resetOnSuccess>
          <Field label="Item ID do Pluggy" hint="No Meu Pluggy ou no dashboard do Pluggy, em cada banco conectado.">
            <input name="item_id" required placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" className={inputClass} disabled={!configured} autoComplete="off" />
          </Field>
        </ActionForm>
      </Card>

      {items.map(it => {
        const st = STATUS[it.status ?? ''] ?? { label: it.status ?? '—', tone: 'neutral' as const };
        const linked = it.accounts.some(a => a.account_id || a.card_id);
        return (
          <Card key={it.id}>
            <CardTitle action={<Badge tone={st.tone}>{st.label}</Badge>}>{it.connector_name ?? 'Banco'}</CardTitle>
            <p className="text-xs text-muted">Última sincronização: {fmtWhen(it.last_sync_at)}</p>
            <p className="mb-3 text-xs text-muted">Dados do banco no Pluggy atualizados em: {fmtWhen(it.data_updated_at)}
              {it.data_updated_at && Date.now() - new Date(it.data_updated_at).getTime() > 2 * 86400_000 && (
                <span className="text-warning"> — desatualizados: atualize a conexão no Meu Pluggy (my.pluggy.ai).</span>
              )}
            </p>
            {it.last_error && <p className="mb-3 rounded-xl px-3 py-2 text-sm text-danger">{it.last_error}</p>}

            <ul className="mb-4 divide-y divide-border">
              {it.accounts.map(a => {
                const options = a.kind === 'CARD' ? cards.map(c => ({ v: `c:${c.id}`, l: c.name })) : accounts.map(x => ({ v: `a:${x.id}`, l: x.name }));
                const current = a.account_id ? `a:${a.account_id}` : a.card_id ? `c:${a.card_id}` : '';
                return (
                  <li key={a.id} className="py-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="font-medium">{a.kind === 'CARD' ? '💳 ' : '🏦 '}{a.name}{a.number ? <span className="text-muted"> · {a.number}</span> : null}</span>
                      {a.balance_cents != null && <Money cents={a.balance_cents} tone="auto" />}
                    </div>
                    <ActionForm key={`${current}|${a.sync_from ?? ''}`} action={linkAccountAction} submit="Salvar" className="space-y-2">
                      <input type="hidden" name="of_account_id" value={a.id} />
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <Field label={a.kind === 'CARD' ? 'Cartão no app' : 'Conta no app'}>
                          <select name="holder" defaultValue={current} className={inputClass}>
                            <option value="">— não sincronizar —</option>
                            {options.map(o => <option key={o.v} value={o.v}>{o.l}</option>)}
                          </select>
                        </Field>
                        <Field label="Trazer a partir de" hint={a.sync_from ? `Atual: ${fmtDate(a.sync_from)}` : 'Vazio = sugerido (após o último lançamento)'}>
                          <input type="date" name="sync_from" defaultValue={a.sync_from ?? ''} className={inputClass} />
                        </Field>
                      </div>
                    </ActionForm>
                  </li>
                );
              })}
            </ul>

            <div className="flex flex-wrap items-start gap-2">
              <SyncButton ofItemId={it.id} disabled={!configured || !linked} />
              <ActionButton run={refreshItemAction.bind(null, it.id)}>Pedir atualização ao banco</ActionButton>
              <ActionButton run={removeItemAction.bind(null, it.id)} variant="ghost" confirm="Remover conexão?">Remover</ActionButton>
            </div>
            {!linked && <p className="mt-2 text-xs text-muted">Ligue ao menos uma conta ou cartão para sincronizar.</p>}
            {linked && it.accounts.some(a => !a.account_id && !a.card_id) && (
              <p className="mt-2 text-xs text-muted">Contas marcadas “não sincronizar” ficam de fora: escolha a conta/cartão do app e salve para incluí-las.</p>
            )}
          </Card>
        );
      })}

      <Card>
        <CardTitle>Como funciona</CardTitle>
        <ul className="space-y-1 text-sm text-muted">
          <li>• Cada sincronização cria lotes em <b>Importações</b> (um por conta; no cartão, um por fatura).</li>
          <li>• Só entram transações confirmadas pelo banco; as pendentes chegam numa próxima sincronização.</li>
          <li>• O que já veio por extrato, fatura ou pela planilha antiga aparece como “possível duplicado” e é vinculado, não duplicado.</li>
          <li>• O que você marcar “não importar” não volta. Desfazer o lote permite trazer de novo.</li>
          <li>• A rotina diária sincroniza e <b>confirma sozinha</b> os lotes sem decisão a tomar; sem categoria, o lançamento vai para Pendentes. Fica para você revisar só o lote com possível duplicado, pagamento de fatura sem cartão ou busca de histórico (“Sincronizar agora” também deixa para revisar).</li>
        </ul>
      </Card>
    </div>
  );
}
