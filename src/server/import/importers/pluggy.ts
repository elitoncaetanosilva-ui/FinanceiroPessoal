/**
 * Open Finance via Pluggy: transforma contas/transações da API em `ParsedFile`, para entrar no MESMO pipeline
 * dos arquivos (deduplicação, classificação, revisão, desfazer). Não lê arquivos: `detect` é sempre 0.
 *
 * Sinal: conta → valor do Pluggy já é o do portador (negativo = saída);
 *        cartão → Pluggy usa positivo = compra; no app compra é negativa → inverte.
 * Chave: `pluggy|<id da transação>` (o prefixo próprio separa da família `ext:` dos arquivos, para a camada
 * "possível duplicado" comparar com lançamentos vindos de extratos/faturas importados antes).
 */
import type { ISODate } from '@/lib/dates';
import { coreDescription, norm } from '@/lib/text';
import type { PluggyAccount, PluggyBill, PluggyTransaction } from '@/server/openfinance/pluggy-client';
import { CARD_PAYMENT_CARD_PATTERNS } from '../../seed';
import type { CanonicalRow, Importer, ParsedFile } from '../types';
import { periodOf } from '../util';

const SP = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Data de negócio de uma data do Pluggy: meia-noite UTC = data pura; senão, o dia em São Paulo. */
export function pluggyDate(iso: string | null | undefined): ISODate | null {
  if (!iso) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso) || /T00:00:00(\.0+)?(Z|\+00:00)$/.test(iso)) return iso.slice(0, 10);
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : SP.format(new Date(t));
}

const cents = (v: number) => Math.round(v * 100);

export function pluggyKind(a: Pick<PluggyAccount, 'type'>): 'ACCOUNT' | 'CARD' {
  return a.type === 'CREDIT' ? 'CARD' : 'ACCOUNT';
}

/** Transação ainda não confirmada pelo banco (no cartão, a fatura aberta costuma vir assim até fechar). */
export const isPendingTx = (t: Pick<PluggyTransaction, 'status'> | null | undefined) => Boolean(t?.status && t.status !== 'POSTED');
/** Linha vinda de uma transação pendente (o `raw` da linha é a transação do Pluggy). */
const pendingRow = (raw: unknown) => Boolean(raw && typeof raw === 'object' && isPendingTx(raw as PluggyTransaction));
/** Prefixo da chave de uma compra pendente no cartão: difere de `pluggy|` para a versão confirmada ser vinculada a ela. */
export const PENDING_KEY_PREFIX = 'pluggy-pend';

export function toCanonical(t: PluggyTransaction, kind: 'ACCOUNT' | 'CARD', index: number): CanonicalRow {
  const description = (t.descriptionRaw || t.description || 'Lançamento').replace(/\s+/g, ' ').trim();
  const date = pluggyDate(t.date);
  const amount = cents(t.amountInAccountCurrency ?? t.amount);
  const amountCents = kind === 'CARD' ? -amount : amount;
  const m = t.creditCardMetadata;
  const installment = m?.totalInstallments && m.totalInstallments > 1 && m.installmentNumber
    ? { n: m.installmentNumber, total: m.totalInstallments } : null;
  const d = norm(description);
  const isCardPayment = kind === 'CARD' && amountCents > 0
    && (CARD_PAYMENT_CARD_PATTERNS.some(p => d.includes(p)) || /^(PAGAMENTO|PAGTO|PGTO)\b/.test(d));
  return {
    index, raw: t, date: date ?? '1970-01-01', description, amountCents, installment,
    purchaseDate: installment ? pluggyDate(m?.purchaseDate) : null, externalId: t.id,
    cardLast4: m?.cardNumber ? m.cardNumber.replace(/\D/g, '').slice(-4) || null : null, isCardPayment,
    error: date ? undefined : 'Transação sem data.',
  };
}

export interface PluggyChunk { parsed: ParsedFile; dueDate: ISODate | null }

/**
 * Monta os "arquivos" de uma conta do Pluggy: conta → um; cartão → um por fatura
 * (pelo billId da transação; sem fatura = fatura aberta, que o pipeline calcula pelo ciclo do cartão).
 *
 * Conta: só transações POSTED (as pendentes entram numa sincronização seguinte).
 * Cartão: as pendentes também entram — no Itaú as compras da fatura aberta ficam pendentes até a fatura fechar, e sem
 * elas a fatura atual nunca aparece. Recebem a chave `pluggy-pend|…`: quando o banco confirma com outro id, a versão
 * confirmada cai na camada "possível duplicado" e é vinculada à pendente (não duplica); com o mesmo id, já é conhecida.
 */
export function buildChunks(acc: PluggyAccount, txs: PluggyTransaction[], bills: PluggyBill[] = [], institution = 'Pluggy',
  /** Última data entre TODAS as transações que o banco devolveu (inclusive as já trazidas antes). O saldo do Pluggy é o de agora:
   *  só serve de conferência num lote que termina nessa data — num lote de período antigo ele não é o saldo daquele dia. */
  latestDate?: ISODate | null): PluggyChunk[] {
  const kind = pluggyKind(acc);
  const posted = txs.filter(t => kind === 'CARD' || !isPendingTx(t))
    .sort((a, b) => (a.date === b.date ? (a.id < b.id ? -1 : 1) : a.date < b.date ? -1 : 1));
  const hasPending = txs.some(isPendingTx);
  const dueOf = new Map(bills.map(b => [b.id, pluggyDate(b.dueDate)]));
  const totalOf = new Map(bills.map(b => [b.id, b.totalAmount ?? null]));
  const groups = new Map<string, PluggyTransaction[]>();
  for (const t of posted) {
    const bill = kind === 'CARD' ? t.creditCardMetadata?.billId ?? '' : '';
    const g = bill && dueOf.get(bill) ? bill : '';
    groups.set(g, [...(groups.get(g) ?? []), t]);
  }
  const last4 = (acc.number ?? '').replace(/\D/g, '').slice(-4) || null;
  const out: PluggyChunk[] = [];
  for (const [bill, list] of groups) {
    const rows = list.map((t, i) => toCanonical(t, kind, i));
    const dueDate = bill ? dueOf.get(bill) ?? null : null;
    const total = bill ? totalOf.get(bill) : null;
    const period = periodOf(rows.filter(r => !r.error));
    const current = !latestDate || (period.end != null && period.end >= latestDate);
    const balances = kind === 'ACCOUNT' && acc.balance != null && !hasPending && period.end && current
      ? [{ date: period.end, balanceCents: cents(acc.balance) }] : [];
    out.push({
      dueDate,
      parsed: {
        importerId: pluggy.id, family: 'pluggy', institution, kind,
        account: kind === 'ACCOUNT' ? { branch: null, number: acc.number ?? null } : undefined,
        card: kind === 'CARD' ? { title: acc.marketingName ?? acc.name, last4, dueDate, reportedTotalCents: total != null ? cents(total) : null, open: !bill } : undefined,
        period, balances, rows,
        warnings: kind === 'CARD'
          ? (list.some(isPendingTx) ? [`${list.filter(isPendingTx).length} compra(s) ainda pendente(s) no banco já entram na fatura; quando o banco confirmar, a versão confirmada é vinculada a ela(s), sem duplicar.`] : [])
          : hasPending ? ['Há transações pendentes no banco; elas entram quando forem confirmadas.'] : [],
      },
    });
  }
  return out;
}

export const pluggy: Importer = {
  id: 'pluggy',
  label: 'Open Finance (Pluggy) — sem arquivo, em Configurações',
  partial: true,
  detect: () => 0,
  parse() { throw new Error('O Pluggy não lê arquivos.'); },
  baseKey: r => (r.externalId
    ? `${pendingRow(r.raw) ? PENDING_KEY_PREFIX : 'pluggy'}|${r.externalId}`
    : `pluggy|${r.date}|${r.amountCents}|${norm(r.description)}`),
  // confirmada: pode ser a pendente trazida antes (pluggy-pend) → candidata a vínculo;
  // pendente: nunca se vincula a outra transação do Pluggy (duas compras iguais em dias próximos são duas compras)
  ownFamily: r => (pendingRow(r.raw) ? 'pluggy%' : 'pluggy|%'),
  groupKey: r => `pluggy-g|${coreDescription(r.description)}|${r.amountCents}|${r.installment?.total ?? 1}|${r.purchaseDate ?? ''}`,
  installmentKey: (r, k) => `pluggy-p|${coreDescription(r.description)}|${r.amountCents}|${k}/${r.installment?.total ?? 1}|${r.purchaseDate ?? ''}`,
};
