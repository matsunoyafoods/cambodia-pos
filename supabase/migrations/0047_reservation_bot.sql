-- Cambodia POS: Telegram予約ボット + 店舗ごとの予約種類 (2026-12-07)。
--
-- 販売店舗 (pos_native) のお客様が、店舗専用の Telegram ボットから予約できるようにする。
-- 予約は「承認待ち (pending)」で入り、お店が POS または Telegram のスタッフグループで
-- 承認 (confirmed) / お断り (declined) すると、お客様にボットから通知が届く。
-- I'm Hungry (松之屋フーズ) はボットを接続しない限り従来どおりの動作。
-- 冪等に書いておく (再実行しても壊れない)。

-- 1) 予約: 店舗ごとの自由な予約種類を許可するため、種類の固定チェックを外す。
alter table pos.reservations drop constraint if exists reservations_reservation_type_check;

-- 2) 予約の状態に「承認待ち」「お断り」を追加。
alter table pos.reservations drop constraint if exists reservations_status_check;
alter table pos.reservations
  add constraint reservations_status_check check (status in ('pending', 'confirmed', 'declined', 'cancelled'));

-- 3) 予約の入り口・ボットのお客様情報・承認の記録。
alter table pos.reservations add column if not exists source text not null default 'pos';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'reservations_source_check') then
    alter table pos.reservations add constraint reservations_source_check check (source in ('pos', 'telegram'));
  end if;
end $$;
alter table pos.reservations add column if not exists telegram_chat_id bigint;
alter table pos.reservations add column if not exists customer_lang text;
alter table pos.reservations add column if not exists decided_by_name text;
alter table pos.reservations add column if not exists decided_at timestamptz;

create index if not exists reservations_store_chat_idx on pos.reservations (store_id, telegram_chat_id);

-- 4) ボットの会話の途中状態 (お客様ごと)。
create table if not exists pos.reservation_bot_sessions (
  store_id    uuid not null references pos.stores(id) on delete cascade,
  chat_id     bigint not null,
  lang        text not null default 'en',
  state       jsonb not null default '{}',
  updated_at  timestamptz not null default now(),
  primary key (store_id, chat_id)
);
alter table pos.reservation_bot_sessions enable row level security;
grant all on pos.reservation_bot_sessions to service_role;

-- 5) 店舗ごとの秘密情報 (ボットのトークン等)。pos.stores.settings は公開APIでも
--    返すため、そこには絶対に入れない。service_role 経由のサーバー処理からのみ読む。
create table if not exists pos.store_secrets (
  store_id    uuid not null references pos.stores(id) on delete cascade,
  key         text not null,
  value       text not null,
  updated_at  timestamptz not null default now(),
  primary key (store_id, key)
);
alter table pos.store_secrets enable row level security;
grant all on pos.store_secrets to service_role;
