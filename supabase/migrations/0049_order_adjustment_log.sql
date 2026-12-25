-- 0049: 会計済み注文の後からの修正履歴 (2026-12-25)
-- Tom「この会計は10%OFFだったんだけど、間違えて10%OFFしていなかったので訂正して欲しい」への対応で、
-- 会計済み注文の割引を後から直せるようにした (/api/orders/[id]/discount)。
-- 「履歴を編集した場合履歴が残るようにしてください」の方針に合わせ、修正前後を残す。
-- このテーブルが無くても割引の修正自体は動く (履歴の書き込みに失敗しても修正は止めない)。
create table if not exists pos.order_adjustment_log (
  id              uuid primary key default gen_random_uuid(),
  store_id        uuid not null,
  order_id        uuid not null references pos.orders(id) on delete cascade,
  kind            text not null,            -- 'discount'
  before          jsonb not null,
  after           jsonb not null,
  adjusted_by_name text,
  created_at      timestamptz not null default now()
);
create index if not exists order_adjustment_log_order_idx on pos.order_adjustment_log (order_id);
alter table pos.order_adjustment_log enable row level security;
