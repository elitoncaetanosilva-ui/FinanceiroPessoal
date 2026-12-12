/**
 * Cliente mínimo da API do Pluggy (https://api.pluggy.ai) — só leitura, exceto pedir atualização do item.
 *
 *   POST /auth {clientId, clientSecret} → { apiKey }   (válida ~2 h; enviada no cabeçalho X-API-KEY)
 *   GET  /items/{id}                     → item (conector, status)
 *   PATCH /items/{id}                    → pede ao Pluggy para buscar dados novos no banco
 *   GET  /accounts?itemId=               → contas (BANK) e cartões (CREDIT)
 *   GET  /v2/transactions?accountId=&dateFrom=&dateTo=  → transações, paginadas por cursor (next/after)
 *   GET  /bills?accountId=               → faturas fechadas do cartão (vencimento, total)
 *
 * Credenciais: PLUGGY_CLIENT_ID / PLUGGY_CLIENT_SECRET (variáveis de ambiente; nunca no banco nem no git).
 * O `fetch` é injetável para os testes não dependerem da rede.
 */
import { DomainError } from '../domain/types';

export interface PluggyItem {
  id: string;
  status: string;                       // UPDATED, UPDATING, LOGIN_ERROR, OUTDATED, WAITING_USER_INPUT...
  executionStatus?: string | null;
  lastUpdatedAt?: string | null;
  connector?: { id: number; name: string; institutionUrl?: string | null } | null;
}

export interface PluggyAccount {
  id: string;
  itemId?: string;
  type: 'BANK' | 'CREDIT' | string;
  subtype?: string | null;              // CHECKING_ACCOUNT, SAVINGS_ACCOUNT, CREDIT_CARD
  name: string;
  marketingName?: string | null;
  number?: string | null;
  balance?: number | null;
  currencyCode?: string | null;
  bankData?: { transferNumber?: string | null; closingBalance?: number | null } | null;
  creditData?: { brand?: string | null; balanceCloseDate?: string | null; balanceDueDate?: string | null; creditLimit?: number | null } | null;
}

export interface PluggyTransaction {
  id: string;
  accountId?: string;
  date: string;                         // ISO 8601 (ex.: 2026-09-01T03:00:00.000Z)
  description: string;
  descriptionRaw?: string | null;
  amount: number;                       // conta: negativo = saída; cartão: positivo = compra, negativo = pagamento/estorno
  amountInAccountCurrency?: number | null;
  currencyCode?: string | null;
  type?: 'DEBIT' | 'CREDIT' | string;
  status?: 'POSTED' | 'PENDING' | string | null;
  category?: string | null;
  creditCardMetadata?: {
    installmentNumber?: number | null; totalInstallments?: number | null; totalAmount?: number | null;
    purchaseDate?: string | null; cardNumber?: string | null; billId?: string | null;
  } | null;
}

export interface PluggyBill { id: string; dueDate: string; totalAmount?: number | null }

type Fetch = typeof fetch;

export class PluggyClient {
  private apiKey: string | null = null;
  private apiKeyAt = 0;
  constructor(private readonly opts: { clientId: string; clientSecret: string; baseUrl?: string; fetch?: Fetch }) {}

  private get base() { return (this.opts.baseUrl ?? 'https://api.pluggy.ai').replace(/\/$/, ''); }
  private get f(): Fetch { return this.opts.fetch ?? fetch; }

  private async key(): Promise<string> {
    if (this.apiKey && Date.now() - this.apiKeyAt < 90 * 60_000) return this.apiKey;
    const r = await this.f(`${this.base}/auth`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ clientId: this.opts.clientId, clientSecret: this.opts.clientSecret }),
    });
    if (!r.ok) throw new DomainError(r.status === 401 || r.status === 403 ? 'Pluggy recusou as credenciais (PLUGGY_CLIENT_ID/SECRET).' : `Pluggy indisponível (HTTP ${r.status}).`);
    const j = await r.json() as { apiKey?: string };
    if (!j.apiKey) throw new DomainError('Pluggy não devolveu a chave de acesso.');
    this.apiKey = j.apiKey; this.apiKeyAt = Date.now();
    return j.apiKey;
  }

  private async call<T>(method: 'GET' | 'PATCH', path: string, query?: Record<string, string | number | undefined>): Promise<T> {
    const u = new URL(this.base + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== '') u.searchParams.set(k, String(v));
    const r = await this.f(u.toString(), {
      method, headers: { 'X-API-KEY': await this.key(), accept: 'application/json', ...(method === 'PATCH' ? { 'content-type': 'application/json' } : {}) },
      body: method === 'PATCH' ? '{}' : undefined,
    });
    if (r.status === 404) throw new DomainError('Não encontrado no Pluggy (confira o id do item).');
    if (!r.ok) {
      const why = await r.json().then((b: { message?: string }) => b?.message, () => null).catch(() => null);
      throw new DomainError(`Erro do Pluggy (HTTP ${r.status}) em ${path.split('?')[0]}${why ? `: ${String(why).slice(0, 200)}` : '.'}`);
    }
    return r.json() as Promise<T>;
  }

  getItem(itemId: string) { return this.call<PluggyItem>('GET', `/items/${encodeURIComponent(itemId)}`); }
  updateItem(itemId: string) { return this.call<PluggyItem>('PATCH', `/items/${encodeURIComponent(itemId)}`); }

  async listAccounts(itemId: string): Promise<PluggyAccount[]> {
    const j = await this.call<{ results: PluggyAccount[] }>('GET', '/accounts', { itemId });
    return j.results ?? [];
  }

  async listBills(accountId: string): Promise<PluggyBill[]> {
    try {
      const j = await this.call<{ results: PluggyBill[] }>('GET', '/bills', { accountId });
      return j.results ?? [];
    } catch { return []; }   // nem todo conector oferece faturas: o app calcula pelo ciclo do cartão
  }

  /**
   * Todas as transações da conta no período (YYYY-MM-DD).
   * `GET /v2/transactions?accountId&dateFrom&dateTo` → `{ results, next }`; `next` é uma query string
   * (ex.: `accountId=…&after=…`) ou null na última página. A listagem por página (`GET /transactions`) foi
   * desligada pelo Pluggy (HTTP 410) e a API v2 recusa parâmetros desconhecidos (page, pageSize, from, to).
   *
   * Busca em janelas de um mês: cada pedido fica bem abaixo do limite de uma página, então nada se perde
   * mesmo que o cursor não venha. Se uma janela ainda vier cheia e sem cursor, ela é dividida ao meio.
   */
  async listTransactions(accountId: string, from: string, to?: string): Promise<PluggyTransaction[]> {
    const end = to ?? new Date().toISOString().slice(0, 10);
    const byId = new Map<string, PluggyTransaction>();
    for (let start = from; start <= end; start = addDaysIso(monthEndIso(start), 1)) {
      const stop = monthEndIso(start) < end ? monthEndIso(start) : end;
      for (const t of await this.listWindow(accountId, start, stop)) byId.set(t.id, t);
    }
    return [...byId.values()];
  }

  private async listWindow(accountId: string, from: string, to: string): Promise<PluggyTransaction[]> {
    const out: PluggyTransaction[] = [];
    const seen = new Set<string>();
    let after: string | undefined;
    let pages = 0;
    for (; pages < 200; pages++) {
      const j = await this.call<Record<string, unknown> & { results?: PluggyTransaction[] }>(
        'GET', '/v2/transactions', after ? { accountId, after } : { accountId, dateFrom: from, dateTo: to });
      const results = Array.isArray(j.results) ? j.results : [];
      out.push(...results);
      const next = nextOf(j);
      after = cursorFrom(next);
      // diagnóstico sem dados financeiros: só o formato da resposta (lido nos logs da Vercel)
      console.info('[pluggy] v2/transactions', JSON.stringify({
        from, to, page: pages + 1, keys: Object.keys(j), results: results.length,
        next: next == null ? null : typeof next, nextHasAfter: Boolean(after),
      }));
      if (!after || seen.has(after) || !results.length) break;
      seen.add(after);
    }
    if (!after && out.length >= FULL_PAGE && from < to) {
      // janela cheia sem cursor: divide ao meio para não perder transações
      const mid = addDaysIso(from, Math.floor(diffDaysIso(to, from) / 2));
      const byId = new Map<string, PluggyTransaction>();
      for (const t of [...await this.listWindow(accountId, from, mid), ...await this.listWindow(accountId, addDaysIso(mid, 1), to)]) byId.set(t.id, t);
      return [...byId.values()];
    }
    return out;
  }
}

/** Uma página "cheia" do Pluggy: com essa quantidade e sem cursor, pode haver mais transações na janela. */
const FULL_PAGE = 500;

const addDaysIso = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const diffDaysIso = (a: string, b: string) => Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000);
const monthEndIso = (d: string) => { const [y, m] = d.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };

/** O link da próxima página, onde quer que o Pluggy o coloque (`next`, `nextCursor`, `links.next`, `pagination.next`…). */
function nextOf(j: Record<string, unknown>): string | null {
  const pick = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const obj = (v: unknown) => (v && typeof v === 'object' ? v as Record<string, unknown> : {});
  return pick(j.next) ?? pick(j.nextCursor) ?? pick(j.cursor) ?? pick(j.after)
    ?? pick(obj(j.links).next) ?? pick(obj(j.pagination).next) ?? pick(obj(j.pagination).nextCursor) ?? pick(obj(j.page).next);
}

/** Extrai o cursor `after` do `next` do Pluggy (query string, URL ou, por garantia, o cursor puro). */
export function cursorFrom(next: string | null | undefined): string | undefined {
  if (!next) return undefined;
  if (!next.includes('=')) return next;
  const q = next.includes('?') ? next.slice(next.indexOf('?') + 1) : next;
  return new URLSearchParams(q).get('after') ?? undefined;
}

export function pluggyConfigured() {
  return Boolean(process.env.PLUGGY_CLIENT_ID && process.env.PLUGGY_CLIENT_SECRET);
}

let shared: PluggyClient | null = null;
/** Cliente com as credenciais do ambiente (uma instância por processo, para reaproveitar a apiKey). */
export function pluggyFromEnv(): PluggyClient {
  const clientId = process.env.PLUGGY_CLIENT_ID, clientSecret = process.env.PLUGGY_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new DomainError('Integração Pluggy não configurada: defina PLUGGY_CLIENT_ID e PLUGGY_CLIENT_SECRET.');
  shared ??= new PluggyClient({ clientId, clientSecret, baseUrl: process.env.PLUGGY_BASE_URL });
  return shared;
}
