-- FlashLab — Finanzas: meses marcados como cobrados o pagados por movimiento.
-- Correr en Supabase Dashboard → SQL Editor → New query → Run (después de
-- 0030_finance_sort_order.sql).
--
-- Lista de meses 'YYYY-MM' donde el movimiento ya se cumplió (checkbox marcado).
-- Para movimientos fijos (recurring = true), cada mes tiene su propia marca
-- sin afectar meses anteriores ni futuros.

alter table public.finance_entries
  add column if not exists done_months text[] not null default '{}';
