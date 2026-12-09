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
 * Só transações POSTED: as pendentes mudam de id/valor e entram numa sincronização seguinte.
 */
export function buildChunks(acc: PluggyAccount, txs: PluggyTransaction[], bills: PluggyBill[] = [], institution = 'Pluggy'): PluggyChunk[] {
  const kind = pluggyKind(acc);
  const posted = txs.filter(t => !t.status || t.status === 'POSTED')
    .sort((a, b) => (a.date === b.date ? (a.id < b.id ? -1 : 1) : a.date < b.date ? -1 : 1));
  const hasPending = posted.length !== txs.length;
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
    const balances = kind === 'ACCOUNT' && acc.balance != null && !hasPending && period.end
      ? [{ date: period.end, balanceCents: cents(acc.balance) }] : [];
    out.push({
      dueDate,
      parsed: {
        importerId: pluggy.id, family: 'pluggy', institution, kind,
        account: kind === 'ACCOUNT' ? { branch: null, number: acc.number ?? null } : undefined,
        card: kind === 'CARD' ? { title: acc.marketingName ?? acc.name, last4, dueDate, reportedTotalCents: total != null ? cents(total) : null, open: !bill } : undefined,
        period, balances, rows,
        warnings: hasPending ? ['Há transações pendentes no banco; elas entram quando forem confirmadas.'] : [],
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
  baseKey: r => (r.externalId ? `pluggy|${r.externalId}` : `pluggy|${r.date}|${r.amountCents}|${norm(r.description)}`),
  groupKey: r => `pluggy-g|${coreDescription(r.description)}|${r.amountCents}|${r.installment?.total ?? 1}|${r.purchaseDate ?? ''}`,
  installmentKey: (r, k) => `pluggy-p|${coreDescription(r.description)}|${r.amountCents}|${k}/${r.installment?.total ?? 1}|${r.purchaseDate ?? ''}`,
};
