import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createPosAdminClient, getPosStoreId } from '@/lib/supabase/admin';
import { withPosStaff } from '@/lib/pos-auth';
import { afterStatusChangeFromPos, type ReservationRow } from '@/lib/reservation-bot/server';

type RouteContext = { params: Promise<{ id: string }> };

type Row = {
  id: string;
  reservation_type: string;
  customer_name: string;
  phone: string | null;
  party_size: number | null;
  reservation_date: string;
  reservation_time: string | null;
  details: Record<string, string> | null;
  notes: string | null;
  status: string;
  created_by_name: string | null;
  created_at: string;
  source: string;
  decided_by_name: string | null;
  telegram_chat_id: number | null;
  customer_lang: string | null;
};

function toApi(row: Row) {
  return {
    id: row.id,
    reservationType: row.reservation_type,
    customerName: row.customer_name,
    phone: row.phone,
    partySize: row.party_size,
    reservationDate: row.reservation_date,
    reservationTime: row.reservation_time,
    details: row.details ?? {},
    notes: row.notes,
    status: row.status,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    source: row.source === 'telegram' ? ('telegram' as const) : ('pos' as const),
    decidedByName: row.decided_by_name,
  };
}

const updateSchema = z.object({
  status: z.enum(['confirmed', 'declined', 'cancelled']),
});

// 状態の変更: キャンセル (電話等でのキャンセル連絡) と、Telegram予約の承認 (confirmed) / お断り
// (declined)。Telegram予約なら変更後にお客様・スタッフグループへボットから知らせる (2026-12-07 追加)。
export const PATCH = withPosStaff('part_time', async (session, req, ctx: RouteContext) => {
  const { id } = await ctx.params;
  // 'app:' プレフィックスは matsunoya-dine 側 (public.reservations) の予約を読み取り専用で
  // マージ表示しているだけの仮想ID。ここでは書き込めない (2026-08-31 追加)。
  if (id.startsWith('app:')) {
    return NextResponse.json({ error: 'アプリ予約はPOSからは編集できません' }, { status: 400 });
  }
  const json = await req.json().catch(() => null);
  const parsed = updateSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  }

  const storeId = getPosStoreId();
  const supabase = createPosAdminClient();
  const { data: current, error: currentError } = await supabase
    .from('reservations')
    .select('status')
    .eq('id', id)
    .eq('store_id', storeId)
    .maybeSingle();
  if (currentError) return NextResponse.json({ error: currentError.message }, { status: 500 });
  if (!current) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const prevStatus = current.status as string;
  const next = parsed.data.status;
  if ((next === 'confirmed' || next === 'declined') && prevStatus !== 'pending') {
    return NextResponse.json({ error: 'この予約はすでに処理されています' }, { status: 409 });
  }

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('reservations')
    .update({
      status: next,
      updated_at: now,
      ...(prevStatus === 'pending' && next !== 'cancelled' ? { decided_by_name: session.displayName, decided_at: now } : {}),
    })
    .eq('id', id)
    .eq('store_id', storeId)
    .select(
      'id, reservation_type, customer_name, phone, party_size, reservation_date, reservation_time, details, notes, status, created_by_name, created_at, source, decided_by_name, telegram_chat_id, customer_lang',
    )
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const row = data as Row;
  const botRow: ReservationRow = {
    id: row.id,
    reservation_type: row.reservation_type,
    customer_name: row.customer_name,
    phone: row.phone,
    party_size: row.party_size,
    reservation_date: row.reservation_date,
    reservation_time: row.reservation_time,
    notes: row.notes,
    status: row.status,
    source: row.source,
    telegram_chat_id: row.telegram_chat_id,
    customer_lang: row.customer_lang,
  };
  await afterStatusChangeFromPos(storeId, botRow, prevStatus, session.displayName).catch((err) =>
    console.error('[reservations] telegram notify failed', err),
  );
  return NextResponse.json(toApi(row));
});
