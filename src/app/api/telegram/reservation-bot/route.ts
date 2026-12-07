import { NextResponse } from 'next/server';
import { createPosAdminClient, getPosStoreId } from '@/lib/supabase/admin';
import { LANGS, LANG_LABEL, LOCALE_FOR_LANG, type Lang } from '@/lib/i18n/lang';
import { buildSlots, hhmmToMinutes, type ReservationConfig } from '@/lib/reservation-config';
import { bt, typeName } from '@/lib/reservation-bot/messages';
import {
  RESERVATION_ROW_COLS,
  SECRET_BOT_TOKEN,
  SECRET_WEBHOOK,
  addDays,
  asLang,
  getSecret,
  loadReservationContext,
  notifyCustomer,
  notifyStaffNew,
  notifyStaffText,
  phnomPenhNow,
  reservationSummary,
  saveReservationConfig,
  tg,
  type ReservationRow,
} from '@/lib/reservation-bot/server';

// Telegram予約ボットの受信口 (2026-12-07 追加)。Telegram からの webhook (公開・認証は
// X-Telegram-Bot-Api-Secret-Token ヘッダーで確認)。1デプロイ=1店舗なので店舗は POS_STORE_ID。
//
// お客様 (個人チャット): 言語選択 → 予約種類 → 日付 → 時間 → 人数 → お名前 → 電話 → ご要望 → 確認
//   → pos.reservations に「承認待ち」で登録し、スタッフグループへ承認・お断りボタン付きで通知。
//   「自分の予約」から承認待ち・確定の予約をキャンセルできる。
// スタッフ (グループ): /link <コード> でグループを登録。承認・お断りボタンで確定/お断り → お客様へ通知。

type Supabase = ReturnType<typeof createPosAdminClient>;

type Draft = {
  type?: string;
  date?: string;
  time?: string;
  party?: number;
  name?: string;
  phone?: string;
  notes?: string;
};
type BotState = { step?: string; draft?: Draft; datePage?: number };

type TgUser = { id: number; first_name?: string; last_name?: string; username?: string };
type TgChat = { id: number; type: string; title?: string };
type TgMessage = {
  message_id: number;
  chat: TgChat;
  from?: TgUser;
  text?: string;
  contact?: { phone_number: string; user_id?: number };
};
type TgCallback = { id: string; from: TgUser; message?: TgMessage; data?: string };
type TgUpdate = { message?: TgMessage; callback_query?: TgCallback };

type Ctx = {
  supabase: Supabase;
  storeId: string;
  token: string;
  config: ReservationConfig;
  storeName: string;
};

const DATES_PER_PAGE = 8;

export async function POST(req: Request) {
  const supabase = createPosAdminClient();
  const storeId = getPosStoreId();
  const [token, secret] = await Promise.all([
    getSecret(supabase, storeId, SECRET_BOT_TOKEN),
    getSecret(supabase, storeId, SECRET_WEBHOOK),
  ]);
  if (!token || !secret || req.headers.get('x-telegram-bot-api-secret-token') !== secret) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  const update = (await req.json().catch(() => null)) as TgUpdate | null;
  if (!update) return NextResponse.json({ ok: true });

  const { config, storeName, rawSettings } = await loadReservationContext(supabase, storeId);
  // 「使用する機能」で予約をOFFにしている店舗は、ボットから予約を受け付けない
  // (種類を空にして「現在受け付けていません」の案内だけを出す)。
  const features = rawSettings.enabledFeatures as { reservations?: boolean } | undefined;
  const effectiveConfig = features?.reservations === false ? { ...config, types: [] } : config;
  const ctx: Ctx = { supabase, storeId, token, config: effectiveConfig, storeName };

  try {
    if (update.callback_query) {
      await handleCallback(ctx, update.callback_query);
    } else if (update.message) {
      await handleMessage(ctx, update.message);
    }
  } catch (err) {
    // Telegram に 200 以外を返すと同じ更新が再送され続けるため、失敗はログに残して 200 を返す。
    console.error('[reservation-bot] failed', err);
  }
  return NextResponse.json({ ok: true });
}

// ---------------- セッション ----------------

async function loadSession(ctx: Ctx, chatId: number): Promise<{ lang: Lang | null; state: BotState }> {
  const { data } = await ctx.supabase
    .from('reservation_bot_sessions')
    .select('lang, state')
    .eq('store_id', ctx.storeId)
    .eq('chat_id', chatId)
    .maybeSingle();
  if (!data) return { lang: null, state: {} };
  return { lang: asLang(data.lang as string), state: (data.state as BotState) ?? {} };
}

async function saveSession(ctx: Ctx, chatId: number, lang: Lang, state: BotState): Promise<void> {
  await ctx.supabase
    .from('reservation_bot_sessions')
    .upsert({ store_id: ctx.storeId, chat_id: chatId, lang, state, updated_at: new Date().toISOString() }, { onConflict: 'store_id,chat_id' });
}

function send(ctx: Ctx, chatId: number, text: string, replyMarkup?: unknown) {
  return tg(ctx.token, 'sendMessage', { chat_id: chatId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });
}

// ---------------- メッセージ (テキスト・電話番号) ----------------

async function handleMessage(ctx: Ctx, msg: TgMessage) {
  const chatId = msg.chat.id;
  const text = (msg.text ?? '').trim();

  if (msg.chat.type !== 'private') {
    // スタッフグループの登録: /link 1234 (または /link@BotName 1234)
    const m = text.match(/^\/link(?:@\S+)?\s+(\S+)/);
    if (m) {
      const lang = ctx.config.bot.staffLang;
      if (ctx.config.bot.linkCode && m[1] === ctx.config.bot.linkCode) {
        await saveReservationConfig(ctx.supabase, ctx.storeId, (c) => ({
          ...c,
          bot: { ...c.bot, staffChatId: chatId, staffChatTitle: msg.chat.title ?? null, linkCode: null },
        }));
        await send(ctx, chatId, bt(lang, 'linkOk'));
      } else {
        await send(ctx, chatId, bt(lang, 'linkBad'));
      }
    }
    return;
  }

  const { lang, state } = await loadSession(ctx, chatId);

  if (text === '/start' || text.startsWith('/start ') || text === '/lang' || !lang) {
    if (!lang || text === '/lang') return askLanguage(ctx, chatId);
    await saveSession(ctx, chatId, lang, {});
    return showMenu(ctx, chatId, lang);
  }
  if (text === '/my') return showMine(ctx, chatId, lang);
  if (text === '/new') return startBooking(ctx, chatId, lang);

  const draft = state.draft ?? {};
  switch (state.step) {
    case 'name': {
      if (!text || text.startsWith('/')) return send(ctx, chatId, bt(lang, 'askName'));
      draft.name = text.slice(0, 100);
      await saveSession(ctx, chatId, lang, { step: 'phone', draft });
      return askPhone(ctx, chatId, lang);
    }
    case 'phone': {
      const raw = msg.contact?.phone_number ?? text;
      const phone = raw.replace(/[^\d+]/g, '');
      if (phone.replace(/\D/g, '').length < 6 || phone.length > 20) {
        return send(ctx, chatId, bt(lang, 'invalidPhone'));
      }
      draft.phone = phone.startsWith('+') || phone.startsWith('0') ? phone : `+${phone}`;
      await saveSession(ctx, chatId, lang, { step: 'notes', draft });
      await send(ctx, chatId, '✓', { remove_keyboard: true });
      return send(ctx, chatId, bt(lang, 'askNotes'), { inline_keyboard: [[{ text: bt(lang, 'skip'), callback_data: 'nt:skip' }]] });
    }
    case 'notes': {
      if (!text) return;
      draft.notes = text.slice(0, 500);
      await saveSession(ctx, chatId, lang, { step: 'confirm', draft });
      return showConfirm(ctx, chatId, lang, draft);
    }
    default:
      return showMenu(ctx, chatId, lang);
  }
}

// ---------------- ボタン ----------------

async function handleCallback(ctx: Ctx, cb: TgCallback) {
  const data = cb.data ?? '';
  const chat = cb.message?.chat;
  await tg(ctx.token, 'answerCallbackQuery', { callback_query_id: cb.id });
  if (!chat) return;

  // スタッフグループでの承認・お断り
  if (data.startsWith('rv:')) {
    if (chat.type === 'private' || chat.id !== ctx.config.bot.staffChatId) return;
    const [, action, id] = data.split(':');
    return staffDecide(ctx, cb, action === 'a' ? 'confirmed' : 'declined', id);
  }
  if (chat.type !== 'private') return;

  const chatId = chat.id;
  // 押したボタンのキーボードは消して、二度押しを防ぐ
  if (cb.message) {
    await tg(ctx.token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
  }

  if (data.startsWith('lang:')) {
    const lang = asLang(data.slice(5));
    await saveSession(ctx, chatId, lang, {});
    return showMenu(ctx, chatId, lang);
  }

  const { lang: sessionLang, state } = await loadSession(ctx, chatId);
  if (!sessionLang) return askLanguage(ctx, chatId);
  const lang = sessionLang;
  const draft = state.draft ?? {};

  if (data === 'm:new') return startBooking(ctx, chatId, lang);
  if (data === 'm:my') return showMine(ctx, chatId, lang);
  if (data === 'm:lang') return askLanguage(ctx, chatId);

  if (data.startsWith('ty:')) {
    const type = onlineTypes(ctx.config)[Number(data.slice(3))];
    if (!type) return send(ctx, chatId, bt(lang, 'expired'));
    draft.type = type.key;
    await saveSession(ctx, chatId, lang, { step: 'date', draft, datePage: 0 });
    return askDate(ctx, chatId, lang, 0);
  }
  if (data.startsWith('dp:')) {
    const page = Math.max(0, Number(data.slice(3)) || 0);
    await saveSession(ctx, chatId, lang, { ...state, step: 'date', datePage: page });
    return askDate(ctx, chatId, lang, page);
  }
  if (data.startsWith('d:')) {
    const date = data.slice(2);
    if (!draft.type || !availableDates(ctx.config).includes(date)) return send(ctx, chatId, bt(lang, 'expired'));
    draft.date = date;
    await saveSession(ctx, chatId, lang, { ...state, step: 'time', draft });
    return askTime(ctx, chatId, lang, date, state.datePage ?? 0);
  }
  if (data.startsWith('tm:')) {
    const time = data.slice(3);
    if (!draft.date || !availableTimes(ctx.config, draft.date).includes(time)) return send(ctx, chatId, bt(lang, 'expired'));
    draft.time = time;
    await saveSession(ctx, chatId, lang, { ...state, step: 'party', draft });
    return askParty(ctx, chatId, lang);
  }
  if (data.startsWith('ps:')) {
    const n = Number(data.slice(3));
    if (!draft.time || !Number.isInteger(n) || n < 1 || n > ctx.config.schedule.maxPartySize) return send(ctx, chatId, bt(lang, 'expired'));
    draft.party = n;
    await saveSession(ctx, chatId, lang, { ...state, step: 'name', draft });
    const tgName = [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ').slice(0, 100);
    return send(
      ctx,
      chatId,
      bt(lang, 'askName'),
      tgName ? { inline_keyboard: [[{ text: bt(lang, 'useTgName', { name: tgName }), callback_data: 'nm:tg' }]] } : undefined,
    );
  }
  if (data === 'nm:tg') {
    if (state.step !== 'name') return send(ctx, chatId, bt(lang, 'expired'));
    draft.name = [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ').slice(0, 100) || 'Guest';
    await saveSession(ctx, chatId, lang, { ...state, step: 'phone', draft });
    return askPhone(ctx, chatId, lang);
  }
  if (data === 'nt:skip') {
    if (state.step !== 'notes') return send(ctx, chatId, bt(lang, 'expired'));
    draft.notes = undefined;
    await saveSession(ctx, chatId, lang, { ...state, step: 'confirm', draft });
    return showConfirm(ctx, chatId, lang, draft);
  }
  if (data === 'cf:ok') return submit(ctx, chatId, lang, state);
  if (data === 'cf:redo') return startBooking(ctx, chatId, lang);
  if (data === 'cf:quit') {
    await saveSession(ctx, chatId, lang, {});
    await send(ctx, chatId, bt(lang, 'quitted'));
    return showMenu(ctx, chatId, lang);
  }
  if (data.startsWith('cx:')) {
    const id = data.slice(3);
    return send(ctx, chatId, bt(lang, 'cancelAsk'), {
      inline_keyboard: [[{ text: bt(lang, 'cancelYes'), callback_data: `cy:${id}` }, { text: bt(lang, 'back'), callback_data: 'm:my' }]],
    });
  }
  if (data.startsWith('cy:')) return customerCancel(ctx, chatId, lang, data.slice(3));
}

// ---------------- 画面 (質問) ----------------

function askLanguage(ctx: Ctx, chatId: number) {
  const rows = LANGS.map((l) => [{ text: LANG_LABEL[l], callback_data: `lang:${l}` }]);
  return send(ctx, chatId, bt('en', 'chooseLang'), { inline_keyboard: rows });
}

function showMenu(ctx: Ctx, chatId: number, lang: Lang) {
  if (onlineTypes(ctx.config).length === 0) return send(ctx, chatId, bt(lang, 'notAvailable'));
  return send(ctx, chatId, bt(lang, 'welcome', { store: ctx.storeName }), {
    inline_keyboard: [
      [{ text: bt(lang, 'menuNew'), callback_data: 'm:new' }],
      [{ text: bt(lang, 'menuMy'), callback_data: 'm:my' }],
      [{ text: bt(lang, 'menuLang'), callback_data: 'm:lang' }],
    ],
  });
}

function onlineTypes(config: ReservationConfig) {
  return config.types.filter((t) => t.online);
}

async function startBooking(ctx: Ctx, chatId: number, lang: Lang) {
  const types = onlineTypes(ctx.config);
  if (types.length === 0) return send(ctx, chatId, bt(lang, 'notAvailable'));
  if (types.length === 1) {
    await saveSession(ctx, chatId, lang, { step: 'date', draft: { type: types[0].key }, datePage: 0 });
    return askDate(ctx, chatId, lang, 0);
  }
  await saveSession(ctx, chatId, lang, { step: 'type', draft: {} });
  return send(ctx, chatId, bt(lang, 'askType'), {
    inline_keyboard: types.map((t, i) => [{ text: typeName(lang, t, t.key), callback_data: `ty:${i}` }]),
  });
}

function availableTimes(config: ReservationConfig, date: string): string[] {
  const now = phnomPenhNow();
  const dayDiff = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${now.date}T00:00:00Z`)) / 86400000);
  const leadMin = config.schedule.minLeadHours * 60;
  return buildSlots(config.schedule).filter((slot) => dayDiff * 1440 + hhmmToMinutes(slot) - now.minutes >= leadMin);
}

function availableDates(config: ReservationConfig): string[] {
  const now = phnomPenhNow();
  const dates: string[] = [];
  for (let i = 0; i <= config.schedule.daysAhead; i += 1) {
    const d = addDays(now.date, i);
    if (config.schedule.closedWeekdays.includes(now.weekdayOf(d))) continue;
    if (availableTimes(config, d).length === 0) continue;
    dates.push(d);
  }
  return dates;
}

function dateLabel(lang: Lang, date: string): string {
  const wd = new Intl.DateTimeFormat(LOCALE_FOR_LANG[lang], { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));
  return `${date.slice(5).replace('-', '/')} (${wd})`;
}

function askDate(ctx: Ctx, chatId: number, lang: Lang, page: number) {
  const dates = availableDates(ctx.config);
  if (dates.length === 0) return send(ctx, chatId, bt(lang, 'notAvailable'));
  const maxPage = Math.max(0, Math.ceil(dates.length / DATES_PER_PAGE) - 1);
  const p = Math.min(page, maxPage);
  const slice = dates.slice(p * DATES_PER_PAGE, (p + 1) * DATES_PER_PAGE);
  const rows: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < slice.length; i += 2) {
    rows.push(slice.slice(i, i + 2).map((d) => ({ text: dateLabel(lang, d), callback_data: `d:${d}` })));
  }
  const nav: { text: string; callback_data: string }[] = [];
  if (p > 0) nav.push({ text: bt(lang, 'prev'), callback_data: `dp:${p - 1}` });
  if (p < maxPage) nav.push({ text: bt(lang, 'next'), callback_data: `dp:${p + 1}` });
  if (nav.length > 0) rows.push(nav);
  rows.push([{ text: bt(lang, 'quit'), callback_data: 'cf:quit' }]);
  return send(ctx, chatId, bt(lang, 'askDate'), { inline_keyboard: rows });
}

function askTime(ctx: Ctx, chatId: number, lang: Lang, date: string, datePage: number) {
  const times = availableTimes(ctx.config, date);
  const back = [{ text: bt(lang, 'backToDates'), callback_data: `dp:${datePage}` }];
  if (times.length === 0) return send(ctx, chatId, bt(lang, 'noTimes'), { inline_keyboard: [back] });
  const rows: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < times.length; i += 4) {
    rows.push(times.slice(i, i + 4).map((tm) => ({ text: tm, callback_data: `tm:${tm}` })));
  }
  rows.push(back);
  return send(ctx, chatId, bt(lang, 'askTime', { date: dateLabel(lang, date) }), { inline_keyboard: rows });
}

function askParty(ctx: Ctx, chatId: number, lang: Lang) {
  const max = ctx.config.schedule.maxPartySize;
  const rows: { text: string; callback_data: string }[][] = [];
  for (let n = 1; n <= max; n += 5) {
    const row = [];
    for (let k = n; k < n + 5 && k <= max; k += 1) row.push({ text: String(k), callback_data: `ps:${k}` });
    rows.push(row);
  }
  return send(ctx, chatId, `${bt(lang, 'askParty')}\n${bt(lang, 'partyLarge', { max })}`, { inline_keyboard: rows });
}

function askPhone(ctx: Ctx, chatId: number, lang: Lang) {
  return send(ctx, chatId, bt(lang, 'askPhone'), {
    keyboard: [[{ text: bt(lang, 'sharePhone'), request_contact: true }]],
    resize_keyboard: true,
    one_time_keyboard: true,
  });
}

function draftAsRow(draft: Draft, lang: Lang): ReservationRow {
  return {
    id: '',
    reservation_type: draft.type ?? 'normal',
    customer_name: draft.name ?? '',
    phone: draft.phone ?? null,
    party_size: draft.party ?? null,
    reservation_date: draft.date ?? '',
    reservation_time: draft.time ?? null,
    notes: draft.notes ?? null,
    status: 'pending',
    source: 'telegram',
    telegram_chat_id: null,
    customer_lang: lang,
  };
}

function showConfirm(ctx: Ctx, chatId: number, lang: Lang, draft: Draft) {
  return send(ctx, chatId, `${bt(lang, 'confirmTitle')}\n\n${reservationSummary(lang, draftAsRow(draft, lang), ctx.config)}`, {
    inline_keyboard: [
      [{ text: bt(lang, 'send'), callback_data: 'cf:ok' }],
      [
        { text: bt(lang, 'redo'), callback_data: 'cf:redo' },
        { text: bt(lang, 'quit'), callback_data: 'cf:quit' },
      ],
    ],
  });
}

// ---------------- 登録・キャンセル・承認 ----------------

async function submit(ctx: Ctx, chatId: number, lang: Lang, state: BotState) {
  const d = state.draft ?? {};
  if (state.step !== 'confirm' || !d.type || !d.date || !d.time || !d.party || !d.name || !d.phone) {
    return send(ctx, chatId, bt(lang, 'expired'));
  }
  // 入力中に締め切りを過ぎた時間は受け付けない
  if (!availableTimes(ctx.config, d.date).includes(d.time)) return send(ctx, chatId, bt(lang, 'expired'));

  const { data, error } = await ctx.supabase
    .from('reservations')
    .insert({
      store_id: ctx.storeId,
      reservation_type: d.type,
      customer_name: d.name,
      phone: d.phone,
      party_size: d.party,
      reservation_date: d.date,
      reservation_time: d.time,
      details: {},
      notes: d.notes ?? null,
      status: 'pending',
      source: 'telegram',
      telegram_chat_id: chatId,
      customer_lang: lang,
      created_by_name: 'Telegram',
    })
    .select(RESERVATION_ROW_COLS)
    .single();
  if (error || !data) throw new Error(error?.message ?? 'insert failed');

  await saveSession(ctx, chatId, lang, {});
  await send(ctx, chatId, `${bt(lang, 'sent')}\n\n${reservationSummary(lang, data as ReservationRow, ctx.config)}`);
  await notifyStaffNew(ctx.token, ctx.config, data as ReservationRow);
}

async function showMine(ctx: Ctx, chatId: number, lang: Lang) {
  const today = phnomPenhNow().date;
  const { data } = await ctx.supabase
    .from('reservations')
    .select(RESERVATION_ROW_COLS)
    .eq('store_id', ctx.storeId)
    .eq('telegram_chat_id', chatId)
    .in('status', ['pending', 'confirmed'])
    .gte('reservation_date', today)
    .order('reservation_date')
    .order('reservation_time')
    .limit(5);
  const rows = (data as ReservationRow[] | null) ?? [];
  if (rows.length === 0) {
    await send(ctx, chatId, bt(lang, 'myNone'));
    return showMenu(ctx, chatId, lang);
  }
  await send(ctx, chatId, bt(lang, 'myTitle'));
  for (const r of rows) {
    const status = bt(lang, r.status === 'pending' ? 'statusPending' : 'statusConfirmed');
    await send(ctx, chatId, `【${status}】\n${reservationSummary(lang, r, ctx.config)}`, {
      inline_keyboard: [[{ text: bt(lang, 'cancelBtn'), callback_data: `cx:${r.id}` }]],
    });
  }
}

async function customerCancel(ctx: Ctx, chatId: number, lang: Lang, id: string) {
  const { data } = await ctx.supabase
    .from('reservations')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('store_id', ctx.storeId)
    .eq('telegram_chat_id', chatId)
    .in('status', ['pending', 'confirmed'])
    .select(RESERVATION_ROW_COLS)
    .maybeSingle();
  if (!data) return send(ctx, chatId, bt(lang, 'expired'));
  await send(ctx, chatId, bt(lang, 'cancelledByCustomer'));
  await notifyStaffText(ctx.token, ctx.config, data as ReservationRow, 'staffCustomerCancelled');
}

async function staffDecide(ctx: Ctx, cb: TgCallback, status: 'confirmed' | 'declined', id: string) {
  const staffName = [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ') || cb.from.username || 'Telegram';
  const lang = ctx.config.bot.staffLang;
  const { data } = await ctx.supabase
    .from('reservations')
    .update({ status, decided_by_name: staffName, decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('store_id', ctx.storeId)
    .eq('status', 'pending')
    .select(RESERVATION_ROW_COLS)
    .maybeSingle();

  const msg = cb.message;
  if (!data) {
    if (msg) {
      await tg(ctx.token, 'editMessageReplyMarkup', { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } });
      await send(ctx, msg.chat.id, bt(lang, 'staffAlreadyDone'));
    }
    return;
  }
  const r = data as ReservationRow;
  if (msg) {
    await tg(ctx.token, 'editMessageText', {
      chat_id: msg.chat.id,
      message_id: msg.message_id,
      text: `${bt(lang, status === 'confirmed' ? 'staffApproved' : 'staffDeclined', { name: staffName })}\n\n${reservationSummary(lang, r, ctx.config)}`,
    });
  }
  await notifyCustomer(ctx.token, ctx.config, r, status === 'confirmed' ? 'approved' : 'declined');
}
