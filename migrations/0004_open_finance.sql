-- 0004 — Open Finance via Pluggy: conexões (items) e contas/cartões do banco ligados aos do app.
-- As credenciais da API (PLUGGY_CLIENT_ID/SECRET) ficam só em variáveis de ambiente; aqui guardamos ids e estado.
create table of_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  provider text not null default 'PLUGGY' check (provider in ('PLUGGY')),
  item_id text not null,                      -- id do item no Pluggy
  connector_name text,
  status text,                                -- status do item no Pluggy (UPDATED, LOGIN_ERROR, OUTDATED...)
  last_sync_at timestamptz,
  last_error text,
  created_at timestamptz not null default now()
);
create unique index of_items_unique on of_items(user_id, provider, item_id);

create table of_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  of_item_id uuid not null references of_items(id) on delete cascade,
  external_id text not null,                  -- id da conta no Pluggy
  kind text not null check (kind in ('ACCOUNT','CARD')),
  name text not null,
  number text,
  balance_cents bigint,
  account_id uuid references accounts(id),
  card_id uuid references credit_cards(id),
  sync_from date,                             -- primeira data a trazer (definida ao ligar; depois, a partir do último lote)
  updated_at timestamptz not null default now(),
  check (account_id is null or card_id is null),
  check ((kind = 'ACCOUNT' and card_id is null) or (kind = 'CARD' and account_id is null))
);
create unique index of_accounts_unique on of_accounts(user_id, external_id);
