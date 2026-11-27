import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createPosAdminClient, getPosStoreId } from '@/lib/supabase/admin';
import { withPosStaff, posRoleAtLeast } from '@/lib/pos-auth';
import { notifyRegisterClosing } from '@/lib/sales-report-notify';
import { DEFAULT_TIME_PERIODS, WEATHER_CODES, type EthnicityKey, type TimePeriod } from '@/lib/pos-types';
import { computeGuestStats, computeTimePeriodSales, type EthnicityTotal, type TimePeriodSalesResult } from '@/lib/sales-aggregation';

// レジ締め (2026-09-02 実データ連携)。
// これまで register-closing-screen.tsx はシステム合計をすべて固定のデモ値で表示するだけで、
// 「レジ締めを確定」ボタンも DB には一切書き込んでいなかった (pos.register_closings は0件のまま)。
// Tom「レジ締めの時の現金売上が貯まるようにして」への対応で、初めて実データと接続する。
//
// 現金残高 (/api/cash-balance) は、ここで確定したレジ締めの system_cash_total を積み上げていく。
// 1日1回のレジ締めを前提にする (store_id, date の unique制約。シフトごとの複数回締めは今回のスコープ外)。

const USD_DENOMS = [100, 50, 20, 10, 5, 1];
const KHR_DENOMS = [100000, 50000, 20000, 10000, 5000, 2000, 1000, 500, 100];

// カンボジアはDST無しの固定 UTC+7。
function dayRangeUtc(date: string): { startIso: string; endIso: string } {
  const startIso = `${date}T00:00:00+07:00`;
  const endIso = new Date(new Date(startIso).getTime() + 24 * 60 * 60 * 1000).toISOString();
  return { startIso, endIso };
}

// 履歴一覧 (2026-11-06 追加) 用のヘルパー。カンボジアは常にUTC+7 (DST無し、dayRangeUtc と同じ前提)。
function addDaysIso(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function todayIsoUtc7(): string {
  return new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

type SystemTotals = {
  systemCashTotal: number;
  systemTotalsByMethod: Record<string, number>;
  salesTotal: number;
  guestCount: number;
  partyCount: number;
  ethnicityTotals: EthnicityTotal[];
  timePeriodSales: TimePeriodSalesResult[];
};

// 指定日の実売上をその場で集計する (pos.orders が status='paid' かつ paid_at がその日のもの)。
// payments.cash_received_usd が非nullなら現金払い (checkout-screen.tsx の addLine 参照)。
type OrderGuestRow = {
  id: string;
  total: number;
  paid_at: string;
  guest_ethnicity: Partial<Record<EthnicityKey, number>> | null;
  guest_kids_count: number | null;
};

async function getTimePeriods(supabase: ReturnType<typeof createPosAdminClient>, storeId: string): Promise<TimePeriod[]> {
  const { data } = await supabase.from('stores').select('settings').eq('id', storeId).maybeSingle();
  const stored = data?.settings as { timePeriods?: TimePeriod[] } | null;
  return Array.isArray(stored?.timePeriods) && stored.timePeriods.length > 0 ? stored.timePeriods : DEFAULT_TIME_PERIODS;
}

async function computeSystemTotals(supabase: ReturnType<typeof createPosAdminClient>, storeId: string, date: string): Promise<SystemTotals> {
  const { startIso, endIso } = dayRangeUtc(date);
  const [{ data: orders, error: ordersError }, timePeriods] = await Promise.all([
    supabase
      .from('orders')
      .select('id, total, paid_at, guest_ethnicity, guest_kids_count')
      .eq('store_id', storeId)
      .eq('status', 'paid')
      .gte('paid_at', startIso)
      .lt('paid_at', endIso),
    getTimePeriods(supabase, storeId),
  ]);
  if (ordersError) throw new Error(ordersError.message);

  const orderRows = (orders ?? []) as OrderGuestRow[];
  const guestStats = computeGuestStats(orderRows);
  const timePeriodSales = computeTimePeriodSales(orderRows, timePeriods);

  const orderIds = orderRows.map((o) => o.id);
  if (orderIds.length === 0) {
    return {
      systemCashTotal: 0,
      systemTotalsByMethod: {},
      salesTotal: 0,
      guestCount: guestStats.guestCount,
      partyCount: guestStats.partyCount,
      ethnicityTotals: guestStats.ethnicityTotals,
      timePeriodSales,
    };
  }

  const { data: payments, error: paymentsError } = await supabase
    .from('payments')
    .select('method, amount, cash_received_usd')
    .in('order_id', orderIds);
  if (paymentsError) throw new Error(paymentsError.message);

  // 2026-11-27 修正: 現金かどうかは決済方法の設定 (「現金として扱う」= is_cash) で判定する。
  // 以前は cash_received_usd が非nullかどうかだけで判定していたため、Cash で会計した後に
  // 売上レポートで KB Prasac 等へ修正した会計が、現金売上として数えられ続けていた。
  // 決済方法の設定が1件も無い店舗だけ、従来通り cash_received_usd で判定する。
  const { data: methodRows } = await supabase.from('payment_methods').select('name, is_cash').eq('store_id', storeId);
  const cashMethodNames = new Set((methodRows ?? []).filter((m) => m.is_cash).map((m) => m.name as string));
  const isCashPayment = (p: { method: string; cash_received_usd: number | null }) =>
    cashMethodNames.size > 0 ? cashMethodNames.has(p.method) : p.cash_received_usd !== null;

  let systemCashTotal = 0;
  let salesTotal = 0;
  const byMethod: Record<string, number> = {};
  for (const p of payments ?? []) {
    const amount = Number(p.amount);
    salesTotal += amount;
    byMethod[p.method as string] = (byMethod[p.method as string] ?? 0) + amount;
    if (isCashPayment(p as { method: string; cash_received_usd: number | null })) systemCashTotal += amount;
  }
  return {
    systemCashTotal,
    systemTotalsByMethod: byMethod,
    salesTotal,
    guestCount: guestStats.guestCount,
    partyCount: guestStats.partyCount,
    ethnicityTotals: guestStats.ethnicityTotals,
    timePeriodSales,
  };
}

async function getKhrRate(supabase: ReturnType<typeof createPosAdminClient>, storeId: string): Promise<number> {
  const { data } = await supabase.from('stores').select('settings').eq('id', storeId).maybeSingle();
  const stored = data?.settings as { khrRate?: number } | null;
  return typeof stored?.khrRate === 'number' ? stored.khrRate : 4100;
}

// レジ金 (開店時にレジへ入れておく釣銭用の基準額。2026-09-19 追加)。未設定なら0
// (従来通り、システム現金売上とカウント額をそのまま比較する)。
async function getRegisterFloat(supabase: ReturnType<typeof createPosAdminClient>, storeId: string): Promise<number> {
  const { data } = await supabase.from('stores').select('settings').eq('id', storeId).maybeSingle();
  const stored = data?.settings as { registerFloatUsd?: number } | null;
  return typeof stored?.registerFloatUsd === 'number' ? stored.registerFloatUsd : 0;
}

type ClosingRow = {
  id: string;
  date: string;
  shift: string | null;
  system_cash_total: number;
  system_totals_by_method: Record<string, number>;
  counted_usd_bills: Record<string, number>;
  counted_khr_bills: Record<string, number>;
  counted_total_usd: number;
  difference_usd: number;
  register_float_usd: number;
  weather: Record<string, string>;
  comment: string | null;
  confirmed_by_name: string | null;
  confirmed_at: string;
};

function toApi(row: ClosingRow) {
  return {
    id: row.id,
    date: row.date,
    shift: row.shift,
    systemCashTotal: Number(row.system_cash_total),
    systemTotalsByMethod: row.system_totals_by_method ?? {},
    countedUsdBills: row.counted_usd_bills ?? {},
    countedKhrBills: row.counted_khr_bills ?? {},
    countedTotalUsd: Number(row.counted_total_usd),
    differenceUsd: Number(row.difference_usd),
    registerFloatUsd: Number(row.register_float_usd ?? 0),
    weather: row.weather ?? {},
    comment: row.comment,
    confirmedByName: row.confirmed_by_name,
    confirmedAt: row.confirmed_at,
  };
}

const closingSelectCols =
  'id, date, shift, system_cash_total, system_totals_by_method, counted_usd_bills, counted_khr_bills, counted_total_usd, difference_usd, register_float_usd, weather, comment, confirmed_by_name, confirmed_at';

// 指定日のレジ締め状況を取得。既に確定済みならその記録を、未確定ならその場で集計したシステム
// 合計 (未確定・実査待ち) を返す。staff 以上 (締め作業はシフトの担当者が誰でも行えるように)。
export const GET = withPosStaff('part_time', async (session, req) => {
  const url = new URL(req.url);
  const date = url.searchParams.get('date');

  const supabase = createPosAdminClient();
  const storeId = getPosStoreId();

  // 期間指定の履歴一覧モード (2026-11-06 追加。Tom「レジ締め履歴を期間で見れるようにして」)。
  // date を指定しなかった場合はこちら。店舗の資金状況が見える情報のため /api/cash-balance 等と
  // 同じく manager 以上限定 (withPosStaff 自体は 'part_time' のままにして、このブランチだけ
  // 手動でランクを上げてチェックする。単日の締め作業自体は staff でも行えるようにするため)。
  if (!date) {
    if (!posRoleAtLeast(session.role, 'manager')) {
      return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    }
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return NextResponse.json({ error: 'date、または from・to (YYYY-MM-DD) を指定してください' }, { status: 400 });
    }
    if (from > to) {
      return NextResponse.json({ error: 'from は to 以前の日付にしてください' }, { status: 400 });
    }
    const spanDays =
      Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / (24 * 60 * 60 * 1000)) + 1;
    if (spanDays > 366) {
      return NextResponse.json({ error: '期間は366日以内で指定してください' }, { status: 400 });
    }

    const { data, error } = await supabase
      .from('register_closings')
      .select(closingSelectCols)
      .eq('store_id', storeId)
      .gte('date', from)
      .lte('date', to)
      .order('date', { ascending: false });
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    const closings = (data ?? []).map((r) => toApi(r as ClosingRow));
    const confirmedDates = new Set(closings.map((c) => c.date));
    const todayStr = todayIsoUtc7();
    // 期間内で確定済みレジ締めが無い日 (未来日は除く)。Tom が過去に確認した「レジ締めを
    // 飛ばした日があると現金残高がズレる」問題を、見つけやすくするためのリスト。
    const missingDates: string[] = [];
    for (let i = 0; i < spanDays; i++) {
      const d = addDaysIso(from, i);
      if (d > todayStr) break;
      if (!confirmedDates.has(d)) missingDates.push(d);
    }

    return NextResponse.json({ closings, missingDates });
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return NextResponse.json({ error: 'date (YYYY-MM-DD) を指定してください' }, { status: 400 });
  }

  const { data: existing, error: existingError } = await supabase
    .from('register_closings')
    .select(closingSelectCols)
    .eq('store_id', storeId)
    .eq('date', date)
    .maybeSingle();
  if (existingError) return NextResponse.json({ error: existingError.message }, { status: 500 });

  if (existing) {
    return NextResponse.json({ confirmed: true, closing: toApi(existing as ClosingRow) });
  }

  try {
    const totals = await computeSystemTotals(supabase, storeId, date);
    const registerFloatUsd = await getRegisterFloat(supabase, storeId);
    return NextResponse.json({ confirmed: false, ...totals, registerFloatUsd });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : '集計に失敗しました' }, { status: 500 });
  }
});

const billsSchema = z.record(z.string(), z.number().int().min(0));

const weatherSchema = z.record(z.string(), z.enum(WEATHER_CODES));

const postSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日付は YYYY-MM-DD 形式で入力してください'),
  shift: z.string().trim().max(60).optional(),
  countedUsdBills: billsSchema,
  countedKhrBills: billsSchema,
  // 時間帯 (lunch/dinner等) ごとの天候 + 当日コメント (2026-10-07 追加)。
  weather: weatherSchema.optional().default({}),
  comment: z.string().trim().max(500).optional(),
});

// レジ締めを確定。staff 以上。確定した system_cash_total が現金残高に積み上がる。
export const POST = withPosStaff('part_time', async (session, req) => {
  const json = await req.json().catch(() => null);
  const parsed = postSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: 'invalid_request', details: parsed.error.flatten() }, { status: 400 });
  }
  const d = parsed.data;
  const supabase = createPosAdminClient();
  const storeId = getPosStoreId();

  const { data: existing } = await supabase.from('register_closings').select('id').eq('store_id', storeId).eq('date', d.date).maybeSingle();
  if (existing) {
    return NextResponse.json({ error: `${d.date} は既にレジ締め済みです。修正する場合は一度削除してからやり直してください。` }, { status: 409 });
  }

  let totals: SystemTotals;
  try {
    totals = await computeSystemTotals(supabase, storeId, d.date);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : '集計に失敗しました' }, { status: 500 });
  }
  const khrRate = await getKhrRate(supabase, storeId);
  // レジ金 (2026-09-19 追加)。開店時から常にレジに入っている釣銭分は「その日の現金売上」には
  // 含まれないため、実際に数えた現金と比較する基準額に加算する。確定時点の値をスナップショットで
  // register_closings 側にも保存し、後で設定を変更しても過去の記録の差額計算根拠は変わらないようにする。
  const registerFloatUsd = await getRegisterFloat(supabase, storeId);

  const usdSubtotal = USD_DENOMS.reduce((sum, denom) => sum + denom * (d.countedUsdBills[String(denom)] ?? 0), 0);
  const khrSubtotal = KHR_DENOMS.reduce((sum, denom) => sum + denom * (d.countedKhrBills[String(denom)] ?? 0), 0);
  const countedTotalUsd = usdSubtotal + khrSubtotal / khrRate;
  const differenceUsd = countedTotalUsd - (totals.systemCashTotal + registerFloatUsd);

  const { data, error } = await supabase
    .from('register_closings')
    .insert({
      store_id: storeId,
      date: d.date,
      shift: d.shift || null,
      system_cash_total: totals.systemCashTotal,
      system_totals_by_method: totals.systemTotalsByMethod,
      counted_usd_bills: d.countedUsdBills,
      counted_khr_bills: d.countedKhrBills,
      counted_total_usd: countedTotalUsd,
      difference_usd: differenceUsd,
      register_float_usd: registerFloatUsd,
      weather: d.weather,
      comment: d.comment || null,
      confirmed_by: session.staffId,
      confirmed_by_name: session.displayName,
    })
    .select(closingSelectCols)
    .single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  notifyRegisterClosing({
    date: d.date,
    salesTotal: totals.salesTotal,
    systemTotalsByMethod: totals.systemTotalsByMethod,
    countedTotalUsd,
    differenceUsd,
    registerFloatUsd,
    confirmedByName: session.displayName,
    guestCount: totals.guestCount,
    partyCount: totals.partyCount,
    ethnicityTotals: totals.ethnicityTotals,
    timePeriodSales: totals.timePeriodSales,
    weather: d.weather,
    comment: d.comment || null,
  }).catch((err) => console.error('[register-closings] notify failed:', err));

  return NextResponse.json({ closing: toApi(data as ClosingRow) }, { status: 201 });
});
