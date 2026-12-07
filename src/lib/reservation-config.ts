/**
 * 予約の店舗設定 (2026-12-07 追加。Telegram予約ボット・店舗ごとの予約種類)。
 * サーバー・画面の両方で使う型と既定値。pos.stores.settings.reservationConfig に保存する
 * (ボットのトークンなど秘密情報はここに入れず pos.store_secrets に置く)。
 */
import type { Lang } from '@/lib/i18n/lang';

export type ReservationTypeTranslations = Partial<Record<'en' | 'km' | 'zh' | 'ko', string>>;

export type ReservationTypeConfig = {
  /** 予約データに保存されるキー。既存の4種類 (normal 等) はそのまま、追加分は t_xxxx */
  key: string;
  /** 表示名 (日本語)。既存の4種類で空欄なら、従来の表示名を使う */
  name: string;
  translations?: ReservationTypeTranslations;
  /** Telegramボットのお客様にも選ばせるか */
  online: boolean;
};

export type ReservationSchedule = {
  /** 予約を受ける最初・最後の時間 (HH:MM) */
  slotStart: string;
  slotEnd: string;
  /** 時間の刻み (分) */
  intervalMin: number;
  /** 定休日 (0=日曜〜6=土曜) */
  closedWeekdays: number[];
  /** 何日先まで予約できるか */
  daysAhead: number;
  /** 何時間前まで予約できるか */
  minLeadHours: number;
  /** ボットで選べる最大人数 (これを超える場合はお店に直接連絡) */
  maxPartySize: number;
};

export type ReservationBotPublic = {
  /** 接続済みボットのユーザー名 (@なし)。未接続は null */
  username: string | null;
  /** 予約の通知・承認を行うスタッフ用Telegramグループ */
  staffChatId: number | null;
  staffChatTitle: string | null;
  /** スタッフグループを登録するためのコード (/link 1234) */
  linkCode: string | null;
  /** スタッフグループへの通知の言語 (経費グループのメッセージもこの言語) */
  staffLang: Lang;
  /** 経費グループ (支払い画面の写真を読み取って経費の下書きにする、2026-12-07 追加) */
  expenseChatId: number | null;
  expenseChatTitle: string | null;
  /** 経費グループを登録するためのコード (/link_expense 1234) */
  expenseLinkCode: string | null;
};

export type ReservationConfig = {
  types: ReservationTypeConfig[];
  schedule: ReservationSchedule;
  bot: ReservationBotPublic;
};

/** 松之屋フーズで使ってきた従来の4種類 (表示名は画面の翻訳辞書 reservation.typeLabel.* を使う) */
export const LEGACY_TYPE_KEYS = ['normal', 'tenderloin_block', 'birthday_room', 'group'] as const;

export const DEFAULT_SCHEDULE: ReservationSchedule = {
  slotStart: '11:00',
  slotEnd: '21:00',
  intervalMin: 30,
  closedWeekdays: [],
  daysAhead: 30,
  minLeadHours: 2,
  maxPartySize: 10,
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * 保存値 → 既定値で埋めた設定。予約種類が未設定の店舗は、dine連携店舗 (I'm Hungry) なら
 * 従来の4種類、それ以外 (販売店舗) は「通常予約」だけを既定にする (既存の動作を変えないため)。
 */
export function resolveReservationConfig(raw: unknown, isDineLinked: boolean): ReservationConfig {
  const stored = (raw && typeof raw === 'object' ? raw : {}) as Partial<ReservationConfig>;

  const types: ReservationTypeConfig[] =
    Array.isArray(stored.types) && stored.types.length > 0
      ? stored.types
          .filter((t) => t && typeof t.key === 'string' && t.key.length > 0)
          .map((t) => ({
            key: t.key,
            name: typeof t.name === 'string' ? t.name : '',
            translations: t.translations && typeof t.translations === 'object' ? t.translations : {},
            online: t.online === true,
          }))
      : isDineLinked
        ? LEGACY_TYPE_KEYS.map((key) => ({ key, name: '', translations: {}, online: key === 'normal' }))
        : [{ key: 'normal', name: '', translations: {}, online: true }];

  const s = (stored.schedule ?? {}) as Partial<ReservationSchedule>;
  const schedule: ReservationSchedule = {
    slotStart: typeof s.slotStart === 'string' && HHMM.test(s.slotStart) ? s.slotStart : DEFAULT_SCHEDULE.slotStart,
    slotEnd: typeof s.slotEnd === 'string' && HHMM.test(s.slotEnd) ? s.slotEnd : DEFAULT_SCHEDULE.slotEnd,
    intervalMin: typeof s.intervalMin === 'number' && s.intervalMin >= 10 ? s.intervalMin : DEFAULT_SCHEDULE.intervalMin,
    closedWeekdays: Array.isArray(s.closedWeekdays)
      ? s.closedWeekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      : DEFAULT_SCHEDULE.closedWeekdays,
    daysAhead: typeof s.daysAhead === 'number' && s.daysAhead >= 1 ? s.daysAhead : DEFAULT_SCHEDULE.daysAhead,
    minLeadHours: typeof s.minLeadHours === 'number' && s.minLeadHours >= 0 ? s.minLeadHours : DEFAULT_SCHEDULE.minLeadHours,
    maxPartySize: typeof s.maxPartySize === 'number' && s.maxPartySize >= 1 ? s.maxPartySize : DEFAULT_SCHEDULE.maxPartySize,
  };

  const b = (stored.bot ?? {}) as Partial<ReservationBotPublic>;
  const bot: ReservationBotPublic = {
    username: typeof b.username === 'string' ? b.username : null,
    staffChatId: typeof b.staffChatId === 'number' ? b.staffChatId : null,
    staffChatTitle: typeof b.staffChatTitle === 'string' ? b.staffChatTitle : null,
    linkCode: typeof b.linkCode === 'string' ? b.linkCode : null,
    staffLang: (['ja', 'en', 'km', 'zh', 'ko'] as const).includes(b.staffLang as Lang) ? (b.staffLang as Lang) : 'ja',
    expenseChatId: typeof b.expenseChatId === 'number' ? b.expenseChatId : null,
    expenseChatTitle: typeof b.expenseChatTitle === 'string' ? b.expenseChatTitle : null,
    expenseLinkCode: typeof b.expenseLinkCode === 'string' ? b.expenseLinkCode : null,
  };

  return { types, schedule, bot };
}

export function isLegacyTypeKey(key: string): boolean {
  return (LEGACY_TYPE_KEYS as readonly string[]).includes(key);
}

/** "HH:MM" → 分 */
export function hhmmToMinutes(v: string): number {
  const [h, m] = v.split(':').map(Number);
  return h * 60 + m;
}

export function minutesToHhmm(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

/** 予約できる時間の一覧 (その日の現在時刻・何時間前までの制限は呼び出し側で除外する) */
export function buildSlots(schedule: ReservationSchedule): string[] {
  const start = hhmmToMinutes(schedule.slotStart);
  const end = hhmmToMinutes(schedule.slotEnd);
  const slots: string[] = [];
  for (let t = start; t <= end; t += schedule.intervalMin) slots.push(minutesToHhmm(t));
  return slots;
}
