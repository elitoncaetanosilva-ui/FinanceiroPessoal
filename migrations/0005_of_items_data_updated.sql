-- 0005 — quando o Pluggy buscou os dados no banco pela última vez (item.lastUpdatedAt), para mostrar se estão desatualizados
alter table of_items add column data_updated_at timestamptz;
