import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createPosAdminClient, getPosStoreId } from '@/lib/supabase/admin';
import { withPosStaff } from '@/lib/pos-auth';
import { SECRET_BOT_TOKEN, getSecret, loadReservationContext, saveReservationConfig } from '@/lib/reservation-bot/server';

// 予約の店舗設定 (予約種類・予約できる時間・ボットの状態)。2026-12-07 追加。
// 読み取りはスタッフ全員 (予約画面で種類名を表示するため)、変更は manager 以上。

export const GET = withPosStaff('part_time', async () => {
  const supabase = createPosAdminClient();
  const storeId = getPosStoreId();
  const [{ config }, token] = await Promise.all([
    loadReservationContext(supabase, storeId),
    getSecret(supabase, storeId, SECRET_BOT_TOKEN),
  ]);
  return NextResponse.json({ config, botConnected: !!token });
});

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const tr = z.string().trim().max(60).optional();

const putSchema = z.object({
  types: z
    .array(
      z.object({
        key: z.string().regex(/^[a-z0-9_]{1,40}$/),
        name: z.string().trim().max(60),
        translations: z.object({ en: tr, km: tr, zh: tr, ko: tr }).optional(),
        online: z.boolean(),
      }),
    )
    .min(1, '予約の種類を1つ以上残してください')
    .max(20),
  schedule: z.object({
    slotStart: z.string().regex(HHMM),
    slotEnd: z.string().regex(HHMM),
    intervalMin: z.number().int().min(10).max(240),
    closedWeekdays: z.array(z.number().int().min(0).max(6)).max(7),
    daysAhead: z.number().int().min(1).max(180),
    minLeadHours: z.number().int().min(0).max(168),
    maxPartySize: z.number().int().min(1).max(50),
  }),
  staffLang: z.enum(['ja', 'en', 'km', 'zh', 'ko']),
});

export const PUT = withPosStaff('manager', async (_session, req) => {
  const json = await req.json().catch(() => null);
  const parsed = putSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'invalid_request' }, { status: 400 });
  }
  const { types, schedule, staffLang } = parsed.data;
  if (schedule.slotStart > schedule.slotEnd) {
    return NextResponse.json({ error: '最初の時間は最後の時間より前にしてください' }, { status: 400 });
  }
  if (new Set(types.map((t) => t.key)).size !== types.length) {
    return NextResponse.json({ error: '予約の種類が重複しています' }, { status: 400 });
  }
  try {
    const config = await saveReservationConfig(createPosAdminClient(), getPosStoreId(), (c) => ({
      ...c,
      types,
      schedule,
      bot: { ...c.bot, staffLang },
    }));
    return NextResponse.json({ config });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'save failed' }, { status: 500 });
  }
});
