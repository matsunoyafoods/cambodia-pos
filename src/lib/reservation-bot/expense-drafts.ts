import 'server-only';
import { createPosAdminClient } from '@/lib/supabase/admin';
import { runReceiptScan } from '@/lib/receipt-scan';
import { getPredictedCategories } from '@/lib/expense-category-predict';

// 店舗ボットの経費グループ用 (2026-12-07 追加)。支払い画面の写真 → OCR → 下書き
// (pos.expense_ocr_drafts) → Telegramで確認・修正 → 経費 (pos.expenses) に登録。
// I'm Hungry の matsunoya-dine ボット経由 (/api/bridge/telegram-expense-ocr/*) と同じ
// テーブル・同じ考え方 (確認してから登録、ABA送金なので支払元は「その他」)。bridge 側の
// ルートは I'm Hungry の運用に影響させないため触らず、こちらは店舗ボット専用に分けている。

type Supabase = ReturnType<typeof createPosAdminClient>;

export type ExpenseDraft = {
  id: string;
  status: string;
  amount_guess: number | null;
  vendor_guess: string | null;
  category_guess: string | null;
  date_guess: string | null;
};

const DRAFT_COLS = 'id, status, amount_guess, vendor_guess, category_guess, date_guess';

/** 画像を読み取り、支払い画面らしければ下書きを作る。らしくなければ null (無視する) */
export async function createDraftFromImage(
  supabase: Supabase,
  storeId: string,
  imageBase64: string,
  chatId: number,
  messageId: number,
): Promise<ExpenseDraft | null> {
  const { result: scan } = await runReceiptScan(imageBase64);
  if (!scan.looksLikePaymentImage) return null;
  const { data, error } = await supabase
    .from('expense_ocr_drafts')
    .insert({
      store_id: storeId,
      status: 'pending',
      telegram_chat_id: String(chatId),
      telegram_message_id: String(messageId),
      amount_guess: scan.amountGuess,
      vendor_guess: scan.matchedVendor?.name ?? scan.vendorNameGuess ?? null,
      category_guess: scan.matchedCategory?.name ?? null,
      date_guess: scan.dateGuess,
    })
    .select(DRAFT_COLS)
    .single();
  if (error) throw new Error(error.message);
  return data as ExpenseDraft;
}

export async function getDraft(supabase: Supabase, storeId: string, id: string): Promise<ExpenseDraft | null> {
  const { data } = await supabase.from('expense_ocr_drafts').select(DRAFT_COLS).eq('id', id).eq('store_id', storeId).maybeSingle();
  return (data as ExpenseDraft | null) ?? null;
}

export async function updateDraft(
  supabase: Supabase,
  storeId: string,
  id: string,
  patch: Partial<Pick<ExpenseDraft, 'amount_guess' | 'vendor_guess' | 'category_guess'>>,
): Promise<ExpenseDraft | null> {
  const { data } = await supabase
    .from('expense_ocr_drafts')
    .update(patch)
    .eq('id', id)
    .eq('store_id', storeId)
    .eq('status', 'pending')
    .select(DRAFT_COLS)
    .maybeSingle();
  return (data as ExpenseDraft | null) ?? null;
}

/** 下書きを経費として登録。金額・費目が無い/処理済みなら理由を返す */
export async function confirmDraft(
  supabase: Supabase,
  storeId: string,
  id: string,
  confirmedBy: string,
): Promise<{ ok: true; draft: ExpenseDraft } | { ok: false; reason: 'not_pending' | 'missing' }> {
  const draft = await getDraft(supabase, storeId, id);
  if (!draft || draft.status !== 'pending') return { ok: false, reason: 'not_pending' };
  if (draft.amount_guess == null || !draft.category_guess) return { ok: false, reason: 'missing' };

  // 先に下書きを確定状態にしてから経費を作る (ボタンの二度押しで二重登録しないため)
  const { data: locked } = await supabase
    .from('expense_ocr_drafts')
    .update({ status: 'confirmed', confirmed_by_telegram: confirmedBy.slice(0, 120), confirmed_at: new Date().toISOString() })
    .eq('id', id)
    .eq('store_id', storeId)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle();
  if (!locked) return { ok: false, reason: 'not_pending' };

  const { data: expense, error } = await supabase
    .from('expenses')
    .insert({
      store_id: storeId,
      date: draft.date_guess ?? new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10),
      amount_usd: draft.amount_guess,
      category: draft.category_guess,
      vendor: draft.vendor_guess,
      note: `Telegramで確認: ${confirmedBy}`.slice(0, 500),
      payment_status: 'paid',
      paid_at: new Date().toISOString(),
      paid_from: 'other',
      created_by: null,
    })
    .select('id')
    .single();
  if (error) {
    // 経費が作れなかったら下書きを戻して、もう一度押せるようにする
    await supabase.from('expense_ocr_drafts').update({ status: 'pending', confirmed_at: null }).eq('id', id);
    throw new Error(error.message);
  }
  await supabase.from('expense_ocr_drafts').update({ confirmed_expense_id: expense.id }).eq('id', id);
  return { ok: true, draft };
}

export async function rejectDraft(supabase: Supabase, storeId: string, id: string): Promise<boolean> {
  const { data } = await supabase
    .from('expense_ocr_drafts')
    .update({ status: 'rejected', confirmed_at: new Date().toISOString() })
    .eq('id', id)
    .eq('store_id', storeId)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle();
  return !!data;
}

/** 費目の選択肢: mode 't' = 予測上位5件、'a' = 登録済み全件 (設定画面と同じ並び順) */
export async function categoryOptions(supabase: Supabase, storeId: string, mode: 't' | 'a', vendor: string | null): Promise<string[]> {
  if (mode === 't') return getPredictedCategories(supabase, storeId, vendor);
  const { data } = await supabase.from('expense_categories').select('name').eq('store_id', storeId).order('sort_order', { ascending: true });
  return (data ?? []).map((r) => r.name as string);
}
