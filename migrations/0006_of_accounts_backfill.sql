-- 0006 — buscar de novo todo o histórico desde a data inicial na próxima sincronização
-- (ligada ao salvar a data; ao aplicar, ligada para as contas existentes: a busca anterior podia ter parado em 500 transações)
alter table of_accounts add column backfill boolean not null default false;
update of_accounts set backfill = true where account_id is not null or card_id is not null;
