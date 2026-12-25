import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createPosAdminClient, getPosStoreId } from '@/lib/supabase/admin';
import { withPosStaff } from '@/lib/pos-auth';

type RouteContext = { params: Promise<{ id: string }> };

// 会計済み注文の「会計からの割引」を後から修正する (2026-12-25 追加)。
// Tom「この会計は10%OFFだったんだけど、間違えて10%OFFしていなかったので訂正して欲しい」への対応。
// manager以上限定 (deny sub_manager。決済方法の修正・会計取消と同じ線引き)。
//
// 計算は会計画面 (pos-app.tsx の totals) と同じ:
// - ％引きは小計 (subtotal) に対する割合。＄引きは小計が上限。
// - 値引きは「税抜き土台 + サービス料 − クーポン」の範囲まで。VAT は必ず残る。
//   保存済みの total から逆算すると、値引きできる上限 = total + 今の割引 − vat。
// - 合計は total + 今の割引 − 新しい割引。
// 支払いラインが1本の会計のみ対象 (どの支払いの金額を直すかが曖昧になるため。決済方法の修正と同じ)。
// 支払いの金額も新しい合計に合わせる。現金の会計なら、お預かり = 新しい金額・お釣り 0 にそろえる。
const patchSchema = z
  .object({
    percent: z.number().min(0).max(100).optional(),
    amountUsd: z.number().min(0).optional(),
  })
  .refine((v) => (v.percent === undefined) !== (v.amountUsd === undefined), { message: 'percent か amountUsd のどちらか一方を指定してください' });

const round2 = (n: number) => Math.round(n * 100) / 100;

export const PATCH = withPosStaff(
  'manager',
  async (session, req, ctx: RouteContext) => {
    const { id } = await ctx.params;
    const json = await req.json().catch(() => null);
    const parsed = patchSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json({ error: 'invalid_request', details: parsed.error.flatten() }, { status: 400 });
    }

    const supabase = createPosAdminClient();
    const storeId = getPosStoreId();

    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('id, status, subtotal, vat, service, coupon_discount, order_discount, total')
      .eq('id', id)
      .eq('store_id', storeId)
      .maybeSingle();
    if (orderError) return NextResponse.json({ error: orderError.message }, { status: 500 });
    if (!order) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    if (order.status !== 'paid') {
      return NextResponse.json({ error: '会計済みの注文のみ割引を修正できます' }, { status: 409 });
    }

    const { data: payments, error: paymentsError } = await supabase
      .from('payments')
      .select('id, method, amount, cash_received_usd')
      .eq('order_id', id);
    if (paymentsError) return NextResponse.json({ error: paymentsError.message }, { status: 500 });
    if (!payments || payments.length !== 1) {
      return NextResponse.json({ error: '支払いが1回の会計のみ、割引を修正できます (分割払いは対象外です)' }, { status: 409 });
    }
    const payment = payments[0];

    const subtotal = Number(order.subtotal);
    const vat = Number(order.vat);
    const oldTotal = Number(order.total);
    const oldDiscount = Number(order.order_discount);
    const maxDiscount = Math.max(0, round2(oldTotal + oldDiscount - vat));
    const requested =
      parsed.data.percent !== undefined ? subtotal * (parsed.data.percent / 100) : Math.min(subtotal, parsed.data.amountUsd ?? 0);
    const newDiscount = round2(Math.min(requested, maxDiscount));
    const newTotal = round2(oldTotal + oldDiscount - newDiscount);

    const { data: methodRow } = await supabase
      .from('payment_methods')
      .select('is_cash')
      .eq('store_id', storeId)
      .eq('name', payment.method)
      .maybeSingle();
    const isCash = methodRow?.is_cash === true || (methodRow == null && payment.cash_received_usd != null);

    const { error: updateOrderError } = await supabase
      .from('orders')
      .update({ order_discount: newDiscount, total: newTotal })
      .eq('id', id)
      .eq('store_id', storeId);
    if (updateOrderError) return NextResponse.json({ error: updateOrderError.message }, { status: 500 });

    const paymentUpdate: Record<string, unknown> = { amount: newTotal };
    if (isCash) Object.assign(paymentUpdate, { cash_received_usd: newTotal, cash_received_khr: 0, change_usd: 0, change_khr: 0 });
    const { error: updatePaymentError } = await supabase.from('payments').update(paymentUpdate).eq('id', payment.id);
    if (updatePaymentError) return NextResponse.json({ error: updatePaymentError.message }, { status: 500 });

    // 履歴 (テーブルが無い環境でも修正自体は成功として返す)
    await supabase
      .from('order_adjustment_log')
      .insert({
        store_id: storeId,
        order_id: id,
        kind: 'discount',
        before: { orderDiscount: oldDiscount, total: oldTotal, paymentAmount: Number(payment.amount) },
        after: { orderDiscount: newDiscount, total: newTotal, percent: parsed.data.percent ?? null, amountUsd: parsed.data.amountUsd ?? null },
        adjusted_by_name: session.displayName,
      })
      .then(() => undefined, () => undefined);

    return NextResponse.json({ ok: true, orderDiscount: newDiscount, total: newTotal, previousTotal: oldTotal });
  },
  { deny: ['sub_manager'] },
);
