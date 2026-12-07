import 'server-only';
import { createPosAdminClient } from '@/lib/supabase/admin';
import { isLang, type Lang } from '@/lib/i18n/lang';
import { resolveReservationConfig, type ReservationConfig } from '@/lib/reservation-config';
import { bt, typeName } from './messages';

// Telegram予約ボットのサーバー側共通処理 (2026-12-07 追加)。
// 1デプロイ=1店舗 (POS_STORE_ID) なので、ボットも店舗ごとに1つ。トークンは pos.store_secrets。

type Supabase = ReturnType<typeof createPosAdminClient>;

export const SECRET_BOT_TOKEN = 'reservation_bot_token';
export const SECRET_WEBHOOK = 'reservation_bot_webhook_secret';

export type ReservationRow = {
  id: string;
  reservation_type: string;
  customer_name: string;
  phone: string | null;
  party_size: number | null;
  reservation_date: string;
  reservation_time: string | null;
  notes: string | null;
  status: string;
  source: string;
  telegram_chat_id: number | null;
  customer_lang: string | null;
};

export const RESERVATION_ROW_COLS =
  'id, reservation_type, customer_name, phone, party_size, reservation_date, reservation_time, notes, status, source, telegram_chat_id, customer_lang';

export async function loadReservationContext(
  supabase: Supabase,
  storeId: string,
): Promise<{ config: ReservationConfig; storeName: string; rawSettings: Record<string, unknown> }> {
  const [{ data: store }, { data: integration }] = await Promise.all([
    supabase.from('stores').select('name, settings').eq('id', storeId).maybeSingle(),
    supabase.from('integrations').select('menu_source').eq('store_id', storeId).maybeSingle(),
  ]);
  const rawSettings = (store?.settings && typeof store.settings === 'object' ? store.settings : {}) as Record<string, unknown>;
  // pos.integrations に行が無い店舗は従来どおり dine 連携 (I'm Hungry) 扱い。
  const isDineLinked = (integration?.menu_source ?? 'dine_live') === 'dine_live';
  return {
    config: resolveReservationConfig(rawSettings.reservationConfig, isDineLinked),
    storeName: (store?.name as string | undefined) ?? '',
    rawSettings,
  };
}

/** settings.reservationConfig の一部を書き換えて保存する */
export async function saveReservationConfig(
  supabase: Supabase,
  storeId: string,
  patch: (current: ReservationConfig) => ReservationConfig,
): Promise<ReservationConfig> {
  const { config, rawSettings } = await loadReservationContext(supabase, storeId);
  const next = patch(config);
  const { error } = await supabase
    .from('stores')
    .update({ settings: { ...rawSettings, reservationConfig: next }, updated_at: new Date().toISOString() })
    .eq('id', storeId);
  if (error) throw new Error(error.message);
  return next;
}

export async function getSecret(supabase: Supabase, storeId: string, key: string): Promise<string | null> {
  const { data } = await supabase.from('store_secrets').select('value').eq('store_id', storeId).eq('key', key).maybeSingle();
  return (data?.value as string | undefined) ?? null;
}

export async function setSecret(supabase: Supabase, storeId: string, key: string, value: string | null): Promise<void> {
  if (value === null) {
    await supabase.from('store_secrets').delete().eq('store_id', storeId).eq('key', key);
    return;
  }
  const { error } = await supabase
    .from('store_secrets')
    .upsert({ store_id: storeId, key, value, updated_at: new Date().toISOString() }, { onConflict: 'store_id,key' });
  if (error) throw new Error(error.message);
}

export type TgResult<T = unknown> = { ok: boolean; result?: T; description?: string };

export async function tg<T = unknown>(token: string, method: string, body: Record<string, unknown>): Promise<TgResult<T>> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await res.json()) as TgResult<T>;
  } catch (err) {
    return { ok: false, description: err instanceof Error ? err.message : 'network error' };
  }
}

export function asLang(v: string | null | undefined): Lang {
  return isLang(v) ? v : 'en';
}

/** 予約内容の数行 (お客様・スタッフ共通) */
export function reservationSummary(lang: Lang, r: ReservationRow, config: ReservationConfig): string {
  const type = config.types.find((t) => t.key === r.reservation_type);
  return [
    `${bt(lang, 'lType')}: ${typeName(lang, type, r.reservation_type)}`,
    `${bt(lang, 'lDate')}: ${r.reservation_date}${r.reservation_time ? ` ${r.reservation_time}` : ''}`,
    r.party_size != null ? `${bt(lang, 'lParty')}: ${bt(lang, 'persons', { n: r.party_size })}` : null,
    `${bt(lang, 'lName')}: ${r.customer_name}`,
    r.phone ? `${bt(lang, 'lPhone')}: ${r.phone}` : null,
    r.notes ? `${bt(lang, 'lNotes')}: ${r.notes}` : null,
  ]
    .filter((l): l is string => l !== null)
    .join('\n');
}

/** スタッフグループへ「新しい予約 (承認待ち)」を承認・お断りボタン付きで送る */
export async function notifyStaffNew(token: string, config: ReservationConfig, r: ReservationRow): Promise<void> {
  if (!config.bot.staffChatId) return;
  const lang = config.bot.staffLang;
  await tg(token, 'sendMessage', {
    chat_id: config.bot.staffChatId,
    text: `${bt(lang, 'staffNew')}\n\n${reservationSummary(lang, r, config)}`,
    reply_markup: {
      inline_keyboard: [
        [
          { text: bt(lang, 'staffApprove'), callback_data: `rv:a:${r.id}` },
          { text: bt(lang, 'staffDecline'), callback_data: `rv:d:${r.id}` },
        ],
      ],
    },
  });
}

/** スタッフグループへの一言 (お客様のキャンセル、POSでの承認など) */
export async function notifyStaffText(token: string, config: ReservationConfig, r: ReservationRow, headKey: string, vars?: Record<string, string>): Promise<void> {
  if (!config.bot.staffChatId) return;
  const lang = config.bot.staffLang;
  await tg(token, 'sendMessage', {
    chat_id: config.bot.staffChatId,
    text: `${bt(lang, headKey, vars)}\n\n${reservationSummary(lang, r, config)}`,
  });
}

/** お客様へ結果を知らせる (承認・お断り・お店によるキャンセル) */
export async function notifyCustomer(
  token: string,
  config: ReservationConfig,
  r: ReservationRow,
  kind: 'approved' | 'declined' | 'cancelledByStore',
): Promise<void> {
  if (r.source !== 'telegram' || !r.telegram_chat_id) return;
  const lang = asLang(r.customer_lang);
  await tg(token, 'sendMessage', {
    chat_id: r.telegram_chat_id,
    text: `${bt(lang, kind)}\n\n${reservationSummary(lang, r, config)}`,
  });
}

/**
 * POS 画面から状態を変えたとき、Telegram 予約ならお客様とスタッフグループに知らせる
 * (失敗しても状態変更自体は成功扱い)。
 */
export async function afterStatusChangeFromPos(
  storeId: string,
  r: ReservationRow,
  prevStatus: string,
  staffName: string,
): Promise<void> {
  if (r.source !== 'telegram') return;
  const supabase = createPosAdminClient();
  const token = await getSecret(supabase, storeId, SECRET_BOT_TOKEN);
  if (!token) return;
  const { config } = await loadReservationContext(supabase, storeId);
  if (r.status === 'confirmed' && prevStatus === 'pending') {
    await notifyCustomer(token, config, r, 'approved');
    await notifyStaffText(token, config, r, 'staffApproved', { name: staffName });
  } else if (r.status === 'declined') {
    await notifyCustomer(token, config, r, 'declined');
    await notifyStaffText(token, config, r, 'staffDeclined', { name: staffName });
  } else if (r.status === 'cancelled' && prevStatus !== 'cancelled') {
    await notifyCustomer(token, config, r, 'cancelledByStore');
  }
}

// ---- 日付・時間 (カンボジアは固定 UTC+7) ----

export function phnomPenhNow(): { date: string; minutes: number; weekdayOf: (d: string) => number } {
  const now = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return {
    date: now.toISOString().slice(0, 10),
    minutes: now.getUTCHours() * 60 + now.getUTCMinutes(),
    weekdayOf: (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay(),
  };
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
