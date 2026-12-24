'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useStaff } from './staff-context';
import {
  createExpense,
  createExpenseCategory,
  createExpenseVendor,
  deleteExpense,
  deleteExpenseCategory,
  deleteExpenseReceipt,
  deleteExpenseVendor,
  listExpenseCategories,
  listExpenseVendors,
  listExpenses,
  PosExpenseApiError,
  bulkSettleExpenses,
  scanExpenseReceipt,
  settleExpense,
  updateExpense,
  uploadExpenseReceipt,
} from '@/lib/expense-client';
import { downloadCsv } from '@/lib/csv-export';
import type { ExpenseCategory, ExpensePaidFrom, ExpensePaymentStatus, ExpenseRecord, ExpenseVendor } from '@/lib/pos-types';
import {
  createCashDeposit,
  deleteCashDeposit,
  getCashBalance,
  listCashDeposits,
  PosCashApiError,
  updateCashDepositAccount,
  type CashBalance,
  type CashDepositRecord,
} from '@/lib/cash-client';
import { LanguageProvider, useLanguage, STAFF_LANGUAGE_STORAGE_KEY } from './language-context';
import { localeForLang } from '@/lib/i18n/lang';

// 経費管理画面 (2026-08-31 追加)。
// 「経費はよく買うところなどは登録できるようにしましょう！経費は雑費や仕入れなどの項目も登録して
// 選べるようにしましょう！買掛もできるようにね。」への対応。
// - 上部: 誰でも使えるクイック入力フォーム (立て替え購入をその場で記録)
// - 下部: manager 以上限定のレポート (期間絞り込み・合計・編集・削除・買掛の精算) と
//   仕入れ先/費目マスタの管理
//
// 2026-09-28 追加: レシート写真からOCRで費目・仕入れ先を自動入力 (Tom「レシートを読み込んで、
// 既存設定の科目と受領名を自動で選択されるようにしたい。今までにないのは登録しますか？と出る。
// その場合科目だけ自動で受領側は手入力」への対応)。実装は QuickEntryForm 内 scanReceiptAndFill()。
// Google Cloud Vision API (src/lib/receipt-ocr.ts、POST /api/expenses/scan-receipt) を使う —
// Vercel環境変数 GOOGLE_CLOUD_VISION_API_KEY が未設定の間は「準備中」の案内を出し、手入力に
// フォールバックする (機能自体は壊れない)。新規仕入れ先の登録確認は既存方針通り manager 以上のみ
// (POST /api/settings/expense-vendors が manager 限定のため)、staff には確認ダイアログを出さず
// 手入力欄にヒントを出すだけに留める。

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

// PDF出力 (2026-09-01 追加。Tom「経費もタイムカードもPDF出力できるようにして欲しい」)。
// 専用のPDFライブラリは追加せず、ブラウザの印刷機能 (印刷ダイアログの「PDFとして保存」) を使う
// 方式にした。QRコード印刷画面と同じ考え方で、サーバー側でPDF生成の仕組みを新設せずに済む。
function printReport(title: string) {
  const prevTitle = document.title;
  document.title = title;
  window.print();
  document.title = prevTitle;
}

export function ExpensesScreen() {
  return (
    <LanguageProvider storageKey={STAFF_LANGUAGE_STORAGE_KEY} defaultLang="ja">
      <ExpensesScreenInner />
    </LanguageProvider>
  );
}

function ExpensesScreenInner() {
  const { t } = useLanguage();
  const router = useRouter();
  const me = useStaff();
  const isPosNative = me.authMode === 'pos_native';
  const canManage = me.role === 'owner' || me.role === 'manager' || me.role === 'sub_manager';

  const [vendors, setVendors] = useState<ExpenseVendor[]>([]);
  const [categories, setCategories] = useState<ExpenseCategory[]>([]);
  const [mastersError, setMastersError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const loadMasters = useCallback(() => {
    if (!isPosNative) return;
    Promise.all([listExpenseVendors(), listExpenseCategories()])
      .then(([v, c]) => {
        setVendors(v);
        setCategories(c);
      })
      .catch((err) => setMastersError(err instanceof PosExpenseApiError ? err.message : t('expenses.mastersLoadError')));
  }, [isPosNative, t]);

  useEffect(() => {
    loadMasters();
  }, [loadMasters]);

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-background print:h-auto print:overflow-visible">
      <div className="flex flex-shrink-0 items-center gap-3 border-b border-border px-5 py-3 print:hidden">
        <button onClick={() => router.push('/pos')} className="flex h-9 items-center rounded-lg border border-border bg-card px-3 text-[13px] font-semibold">
          ← {t('common.backToRegister')}
        </button>
        <div className="text-[15px] font-bold">{t('expenses.title')}</div>
      </div>
      <div className="flex-1 overflow-auto p-5 print:overflow-visible print:p-0">
        <div className="mx-auto flex max-w-[820px] flex-col gap-6 print:max-w-none">
          {!isPosNative ? (
            <PosNativeOnlyNotice />
          ) : (
            <>
              {mastersError && <div className="text-[12.5px] text-destructive print:hidden">{mastersError}</div>}
              <div className="print:hidden">
                <QuickEntryForm
                  vendors={vendors}
                  categories={categories}
                  onCreated={() => setRefreshKey((k) => k + 1)}
                  onVendorRegistered={loadMasters}
                />
              </div>
              {canManage && (
                <>
                  <div className="print:hidden">
                    <CashBalanceCard refreshKey={refreshKey} onChanged={() => setRefreshKey((k) => k + 1)} />
                  </div>
                  <div className="print:hidden">
                    <PayablesByVendorCard refreshKey={refreshKey} onChanged={() => setRefreshKey((k) => k + 1)} />
                  </div>
                  <ExpenseReport refreshKey={refreshKey} onChanged={() => setRefreshKey((k) => k + 1)} />
                  <div className="print:hidden">
                    <MasterListsSection vendors={vendors} categories={categories} onChanged={loadMasters} />
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// 経費・勤怠は POS PIN ログイン (pos_staff_session Cookie) 専用の API しか無いため、
// matsunoya-dine ログイン (authMode 'dine') で /pos に入っているスタッフには、生の
// "unauthorized" エラーではなくこの案内を出す (2026-09-01 追加。dine ログインでは
// この画面のデータが扱えない、という Tom への説明に対応)。
// dine 対応は別途 matsunoya-dine 側に署名付きトークン発行 API を追加する必要があり、
// 今回は見送り (「I'm hungryアプリ」チャット側の対応事項として later)。
function PosNativeOnlyNotice() {
  const { t } = useLanguage();
  return (
    <div className="rounded-xl border-2 border-amber-300 bg-amber-50 p-5 text-amber-900">
      <p className="mb-2 font-bold">{t('common.posNativeOnlyTitle')}</p>
      <p className="mb-3 text-[13px] leading-relaxed">{t('common.posNativeOnlyBody')}</p>
      <a
        href="/login"
        className="inline-flex h-10 items-center rounded-full bg-primary px-5 text-[13px] font-bold text-primary-foreground shadow-md"
      >
        {t('common.posNativeOnlyLoginLink')}
      </a>
    </div>
  );
}

// 現金残高・銀行入金 (2026-09-02 追加)。
// Tom「レジの中に現金売上が貯まります。現金売上を銀行入金します。現金売上残高がいくらあるか
// 分かるようにしたいです。」への対応。
// 現金残高 = Σ(確定したレジ締めの現金売上) − Σ(銀行入金) − Σ(レジの現金で払った経費、支払い済みのみ)。
// 常に元データから計算する (この画面では表示のみ。レジ締め自体は /pos/register-closing で行う)。
function CashBalanceCard({ refreshKey, onChanged }: { refreshKey: number; onChanged: () => void }) {
  const { t } = useLanguage();
  const [balance, setBalance] = useState<CashBalance | null>(null);
  const [deposits, setDeposits] = useState<CashDepositRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  const load = useCallback(() => {
    setError(null);
    Promise.all([getCashBalance(), listCashDeposits()])
      .then(([b, d]) => {
        setBalance(b);
        setDeposits(d);
      })
      .catch((err) => setError(err instanceof PosCashApiError ? err.message : t('cash.balanceLoadError')));
  }, [t]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  // 過去に使った入金先口座 (入力候補)。新しい順。
  const knownAccounts = Array.from(new Set((deposits ?? []).map((d) => d.bankAccount?.trim()).filter((a): a is string => !!a)));
  const missingAccountCount = (deposits ?? []).filter((d) => !d.bankAccount).length;

  async function handleSetAccount(d: CashDepositRecord) {
    const value = window.prompt(t('cash.setAccountPrompt', { date: d.date, amount: d.amountUsd.toFixed(2) }), d.bankAccount ?? knownAccounts[0] ?? '');
    if (value === null || !value.trim()) return;
    try {
      await updateCashDepositAccount(d.id, value.trim());
      load();
    } catch (err) {
      setError(err instanceof PosCashApiError ? err.message : t('common.saveError'));
    }
  }

  async function handleDeleteDeposit(id: string) {
    if (!confirm(t('cash.deleteDepositConfirm'))) return;
    try {
      await deleteCashDeposit(id);
      load();
      onChanged();
    } catch (err) {
      setError(err instanceof PosCashApiError ? err.message : t('common.deleteError'));
    }
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="mb-3 text-[13.5px] font-semibold">{t('cash.balanceTitle')}</div>
      {error && <div className="mb-2 text-[12.5px] text-destructive">{error}</div>}
      {!balance ? (
        <div className="text-[12.5px] text-muted-foreground">{t('common.loadingEllipsis')}</div>
      ) : (
        <>
          <div className="mb-3 rounded-xl bg-secondary/40 px-4 py-3.5">
            <div className="text-[11px] text-muted-foreground">{t('cash.expectedCashLabel')}</div>
            <div className="text-[24px] font-bold">${balance.balance.toFixed(2)}</div>
            <div className="mt-1.5 text-[11.5px] text-muted-foreground">
              {t('cash.balanceBreakdown', {
                sales: balance.cashSalesTotal.toFixed(2),
                deposits: balance.bankDepositsTotal.toFixed(2),
                expenses: balance.cashExpensesTotal.toFixed(2),
              })}
            </div>
            {balance.baseline && (
              <div className="mt-1 text-[11px] text-muted-foreground">
                {t('cash.baselineNote', { date: balance.baseline.asOfDate, amount: balance.baseline.amountUsd.toFixed(2) })}
              </div>
            )}
            <div className="mt-1 text-[11px] text-muted-foreground">
              {balance.lastClosingDate ? t('cash.lastClosingDate', { date: balance.lastClosingDate }) : t('cash.noClosingYet')}
            </div>
          </div>

          <CashDepositForm
            knownAccounts={knownAccounts}
            onCreated={() => {
              load();
              onChanged();
            }}
          />

          <button onClick={() => setShowHistory((v) => !v)} className="mt-3 text-[12px] font-semibold text-primary">
            {showHistory ? t('cash.hideHistory') : t('cash.showHistory', { count: deposits?.length ?? 0 })}
          </button>
          {missingAccountCount > 0 && (
            <div className="mt-1 text-[11.5px] text-amber-600">{t('cash.missingAccountWarning', { count: missingAccountCount })}</div>
          )}
          {showHistory && (
            <div className="mt-2 flex flex-col gap-1.5">
              {(deposits ?? []).length === 0 && <div className="text-[12px] text-muted-foreground">{t('cash.noDepositsYet')}</div>}
              {deposits?.map((d) => (
                <div key={d.id} className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-[12.5px]">
                  <div>
                    <span className="font-semibold">${d.amountUsd.toFixed(2)}</span>
                    <span className="ml-2 text-muted-foreground">
                      {d.date} ・ {d.bankAccount ?? <span className="text-amber-600">{t('cash.accountNotSet')}</span>}
                      {d.note ? ` ・ ${d.note}` : ''} ・ {d.createdByName ?? '-'}
                    </span>
                  </div>
                  <div className="flex shrink-0 gap-3">
                    <button onClick={() => handleSetAccount(d)} className="text-[11px] font-semibold text-primary">
                      {d.bankAccount ? t('cash.changeAccount') : t('cash.setAccount')}
                    </button>
                    <button onClick={() => handleDeleteDeposit(d.id)} className="text-[11px] font-semibold text-destructive">
                      {t('common.delete')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CashDepositForm({ onCreated, knownAccounts }: { onCreated: () => void; knownAccounts: string[] }) {
  const { t } = useLanguage();
  const [date, setDate] = useState(todayIso());
  const [amount, setAmount] = useState('');
  // 入金先口座 (2026-12-25 追加、必須)。税理士が「どこの通帳へ入れたか」を確認できるように。
  // 口座番号ではなく「ABA (USD)」のような呼び名を入れる。過去に使った口座を候補に出す。
  const [account, setAccount] = useState('');
  const accountValue = account.trim() || knownAccounts[0] || '';
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const amountNum = Number(amount);
  const canSubmit = date && amountNum > 0 && !!accountValue && !submitting;

  async function submit() {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    setDone(false);
    try {
      await createCashDeposit({ date, amountUsd: amountNum, note: note.trim() || undefined, bankAccount: accountValue });
      setAmount('');
      setNote('');
      setDone(true);
      onCreated();
    } catch (err) {
      setError(err instanceof PosCashApiError ? err.message : t('common.registerError'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="rounded-lg border border-dashed border-border p-3.5">
      <div className="mb-2 text-[12.5px] font-semibold">{t('cash.depositFormTitle')}</div>
      <div className="flex flex-wrap items-end gap-2.5">
        <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
          {t('common.dateLabel')}
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="h-9 rounded-lg border border-border px-2.5 text-[12.5px]" />
        </label>
        <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
          {t('cash.depositAmountLabel')}
          <input
            type="number"
            min="0"
            step="0.01"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0.00"
            className="h-9 w-28 rounded-lg border border-border px-2.5 text-[12.5px]"
          />
        </label>
        <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
          {t('cash.depositAccountLabel')}
          <input
            value={account}
            onChange={(e) => setAccount(e.target.value)}
            list="pos-deposit-accounts"
            placeholder={knownAccounts[0] ?? t('cash.depositAccountPlaceholder')}
            className="h-9 w-40 rounded-lg border border-border px-2.5 text-[12.5px]"
          />
          <datalist id="pos-deposit-accounts">
            {knownAccounts.map((a) => (
              <option key={a} value={a} />
            ))}
          </datalist>
        </label>
        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={t('common.notePlaceholder')}
          className="h-9 flex-1 rounded-lg border border-border px-2.5 text-[12.5px]"
        />
        <button
          onClick={submit}
          disabled={!canSubmit}
          className="h-9 rounded-lg bg-primary px-4 text-[12.5px] font-semibold text-primary-foreground disabled:opacity-40"
        >
          {submitting ? t('common.registering') : t('common.recordButton')}
        </button>
      </div>
      {error && <div className="mt-2 text-[11.5px] text-destructive">{error}</div>}
      {done && !error && <div className="mt-2 text-[11.5px] text-emerald-600">{t('cash.recorded')}</div>}
    </div>
  );
}

// 費目/仕入れ先マスタが増えてきた (2026-09-05、松之屋フーズの実データで仕入れ先が約180件) ため、
// 素の <select> だと目的の項目を探すのが大変になる。「仕入れ先の数が多いから探しやすいように
// したい」への対応として、入力しながら候補を絞り込めるコンボボックスに置き換える。
// マスタに無い名前をそのまま自由入力できる (＝ 従来の「その他 (自由入力)」の役割も兼ねる) ため、
// 別途 "__other__" 選択肢や自由入力欄は不要になった。
//
// タブレットでのタップ挙動の不具合 (このファイル内、厨房モニターの長押し問題を参照) を踏まえ、
// 候補選択は素の onClick のみを使い、閉じる判定も blur のタイミングに依存せず
// document 全体の mousedown を見て「外側をタップしたら閉じる」方式にする。
function ComboBoxField({
  label,
  value,
  onChange,
  options,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { id: string; name: string }[];
  placeholder: string;
}) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  // フォーカスで開いた直後は、既に入っている値で候補を絞り込まない (2026-09-29 追加。Tom
  // 「間違っていても消さないとプルダウンできないから詰まる」への対応。OCR自動入力等で
  // 明らかに違う値が入っている時、まず×で消さないと他の候補が見えず不便だった)。タイプし
  //始めたら通常通りその文字列で絞り込む。
  const [filterQuery, setFilterQuery] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handleOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [open]);

  const query = filterQuery.trim().toLowerCase();
  const filtered = query ? options.filter((o) => o.name.toLowerCase().includes(query)) : options;

  return (
    <div ref={containerRef} className="relative">
      <label className="flex flex-col gap-1 text-[11.5px] text-muted-foreground">
        {label}
        <div className="relative">
          <input
            value={value}
            onChange={(e) => {
              onChange(e.target.value);
              setFilterQuery(e.target.value);
              setOpen(true);
            }}
            onFocus={(e) => {
              setFilterQuery('');
              setOpen(true);
              e.target.select();
            }}
            placeholder={placeholder}
            className="h-10 w-48 rounded-lg border border-border px-2.5 pr-7 text-[13px] text-foreground"
          />
          {value && (
            <button
              type="button"
              onClick={() => onChange('')}
              aria-label={t('expenses.clearButtonLabel')}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[15px] leading-none text-muted-foreground"
            >
              ×
            </button>
          )}
        </div>
      </label>
      {open && (
        <div className="absolute left-0 top-full z-20 mt-1 max-h-60 w-56 overflow-y-auto rounded-lg border border-border bg-card shadow-lg">
          {filtered.length === 0 ? (
            <div className="px-3 py-2 text-[12px] text-muted-foreground">{t('expenses.noMatches')}</div>
          ) : (
            filtered.map((o) => (
              <button
                key={o.id}
                type="button"
                onClick={() => {
                  onChange(o.name);
                  setOpen(false);
                }}
                className="block w-full truncate px-3 py-2 text-left text-[12.5px] text-foreground hover:bg-secondary/60"
              >
                {o.name}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function QuickEntryForm({
  vendors,
  categories,
  onCreated,
  onVendorRegistered,
}: {
  vendors: ExpenseVendor[];
  categories: ExpenseCategory[];
  onCreated: () => void;
  /** OCRで見つからなかった仕入れ先をその場で新規登録した時に呼ぶ (マスタ一覧の再取得用)。 */
  onVendorRegistered?: () => void;
}) {
  const { t } = useLanguage();
  const me = useStaff();
  const canManage = me.role === 'owner' || me.role === 'manager' || me.role === 'sub_manager';
  const [date, setDate] = useState(todayIso());
  const [amount, setAmount] = useState('');
  const [category, setCategory] = useState('');
  const [vendor, setVendor] = useState('');
  const [note, setNote] = useState('');
  const [paymentStatus, setPaymentStatus] = useState<ExpensePaymentStatus>('paid');
  // 支払い元 (2026-09-02 追加)。レジの現金から払った経費は現金残高から自動で引かれるため、
  // 誤って残高が減らないよう既定値は「その他」にしている (実際にレジ現金を使った時だけ選ぶ)。
  const [paidFrom, setPaidFrom] = useState<ExpensePaidFrom>('other');
  const [photo, setPhoto] = useState<File | null>(null);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [photoWarning, setPhotoWarning] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  // レシートOCR (2026-09-28 追加)
  const [scanning, setScanning] = useState(false);
  const [ocrWarning, setOcrWarning] = useState<string | null>(null);
  // マッチしなかった仕入れ先の推測名 (自動入力はせず、手入力欄のヒントとしてだけ表示する)
  const [vendorHint, setVendorHint] = useState<string | null>(null);

  const resolvedCategory = category.trim();
  const resolvedVendor = vendor.trim();
  const amountNum = Number(amount);
  const canSubmit = date && amountNum > 0 && resolvedCategory.length > 0 && !submitting;

  function handlePhotoChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0] ?? null;
    setPhoto(file);
    setPhotoPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return file ? URL.createObjectURL(file) : null;
    });
    setOcrWarning(null);
    setVendorHint(null);
    if (file) void scanReceiptAndFill(file);
  }

  // レシートOCRで費目・仕入れ先を自動入力 (2026-09-28 追加)。写真を選んだ瞬間に自動実行する。
  // 仕入れ先がマスタに無い場合、manager 以上には新規登録の確認ダイアログを出す (登録すると
  // 自動選択、断ると手入力ヒントのみ)。staff には確認ダイアログを出さず手入力ヒントのみ
  // (新規仕入れ先の登録は既存方針通り manager 以上限定のため)。失敗しても経費登録自体は
  // 止めない — 常に手入力へフォールバックできる。
  async function scanReceiptAndFill(file: File) {
    setScanning(true);
    try {
      const result = await scanExpenseReceipt(file);
      if (result.amountGuess !== null) setAmount(String(result.amountGuess));
      if (result.dateGuess) setDate(result.dateGuess);
      if (result.matchedCategory) setCategory(result.matchedCategory.name);
      if (result.matchedVendor) {
        setVendor(result.matchedVendor.name);
      } else if (result.vendorNameGuess) {
        if (canManage) {
          // window.confirm() はメインスレッドを同期的にブロックするため、直前の setAmount/
          // setDate/setCategory による再描画が画面に反映される前にダイアログが表示されて
          // しまうことがある (2026-09-28 追加。Tomが確認ダイアログの背後で金額欄が0.00の
          // ままに見えると報告した件への対応)。ダイアログを出す前に1フレーム分だけ処理を
          // 譲り、保留中の再描画を確実に反映させてから確認する。
          await new Promise((resolve) => requestAnimationFrame(resolve));
          if (confirm(t('expenses.registerNewVendorConfirm', { name: result.vendorNameGuess }))) {
            try {
              const created = await createExpenseVendor(result.vendorNameGuess);
              setVendor(created.name);
              onVendorRegistered?.();
            } catch {
              setVendorHint(result.vendorNameGuess);
            }
          } else {
            setVendorHint(result.vendorNameGuess);
          }
        } else {
          setVendorHint(result.vendorNameGuess);
        }
      }
    } catch (err) {
      setOcrWarning(
        err instanceof PosExpenseApiError && err.message === 'ocr_not_configured' ? t('expenses.ocrNotConfigured') : t('expenses.ocrScanFailed'),
      );
    } finally {
      setScanning(false);
    }
  }

  async function submit() {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    setPhotoWarning(null);
    setDone(false);
    try {
      const created = await createExpense({
        date,
        amountUsd: amountNum,
        category: resolvedCategory,
        vendor: resolvedVendor || undefined,
        note: note.trim() || undefined,
        paymentStatus,
        paidFrom: paymentStatus === 'paid' ? paidFrom : undefined,
      });
      // 写真アップロードが失敗しても経費の記録自体は成功しているので、警告表示のみに留める
      // (記録全体を失敗扱いにして再入力させると二重登録の原因になる)。
      if (photo) {
        try {
          await uploadExpenseReceipt(created.id, photo);
        } catch {
          setPhotoWarning(t('expenses.photoUploadWarning'));
        }
      }
      setAmount('');
      setNote('');
      setPaidFrom('other');
      setPhoto(null);
      setPhotoPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setDone(true);
      onCreated();
    } catch (err) {
      setError(err instanceof PosExpenseApiError ? err.message : t('common.registerError'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="mb-3 text-[13.5px] font-semibold">{t('expenses.recordExpenseTitle')}</div>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-2.5">
          <label className="flex flex-col gap-1 text-[11.5px] text-muted-foreground">
            {t('common.dateLabel')}
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="h-10 rounded-lg border border-border px-2.5 text-[13px]" />
          </label>
          <label className="flex flex-col gap-1 text-[11.5px] text-muted-foreground">
            {t('expenses.amountLabel')}
            <input
              type="number"
              min="0"
              step="0.01"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.00"
              className="h-10 w-32 rounded-lg border border-border px-2.5 text-[13px]"
            />
          </label>
        </div>

        <div className="flex flex-wrap gap-2.5">
          <ComboBoxField
            label={t('expenses.categoryLabel')}
            value={category}
            onChange={setCategory}
            options={categories}
            placeholder={t('expenses.comboBoxPlaceholder')}
          />
          <ComboBoxField
            label={t('expenses.vendorLabel')}
            value={vendor}
            onChange={setVendor}
            options={vendors}
            placeholder={vendorHint ?? t('expenses.comboBoxPlaceholder')}
          />
        </div>

        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('common.notePlaceholder')} className="h-10 rounded-lg border border-border px-2.5 text-[13px]" />

        <div className="flex items-center gap-4">
          <label className="flex items-center gap-1.5 text-[12.5px]">
            <input type="radio" checked={paymentStatus === 'paid'} onChange={() => setPaymentStatus('paid')} />
            {t('expenses.paidStatus')}
          </label>
          <label className="flex items-center gap-1.5 text-[12.5px]">
            <input type="radio" checked={paymentStatus === 'unpaid'} onChange={() => setPaymentStatus('unpaid')} />
            {t('expenses.unpaidStatus')}
          </label>
        </div>

        {paymentStatus === 'paid' && (
          <div className="flex items-center gap-4">
            <span className="text-[11.5px] text-muted-foreground">{t('expenses.paidFromLabel')}</span>
            <label className="flex items-center gap-1.5 text-[12.5px]">
              <input type="radio" checked={paidFrom === 'register_cash'} onChange={() => setPaidFrom('register_cash')} />
              {t('expenses.paidFromRegisterCash')}
            </label>
            <label className="flex items-center gap-1.5 text-[12.5px]">
              <input type="radio" checked={paidFrom === 'other'} onChange={() => setPaidFrom('other')} />
              {t('expenses.paidFromOtherFull')}
            </label>
          </div>
        )}

        <div className="flex items-center gap-3">
          <label className="flex h-10 w-fit cursor-pointer items-center gap-1.5 rounded-lg border border-border px-3 text-[12.5px] font-semibold">
            📷 {t('expenses.receiptPhotoLabel')}
            <input type="file" accept="image/*" capture="environment" onChange={handlePhotoChange} className="hidden" />
          </label>
          {photoPreviewUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={photoPreviewUrl} alt={t('expenses.receiptPreviewAlt')} className="h-10 w-10 rounded-md border border-border object-cover" />
          )}
          {scanning && <span className="text-[12.5px] text-muted-foreground">{t('expenses.scanningReceipt')}</span>}
        </div>

        {error && <div className="text-[12.5px] text-destructive">{error}</div>}
        {photoWarning && <div className="text-[12.5px] text-amber-600">{photoWarning}</div>}
        {ocrWarning && <div className="text-[12.5px] text-amber-600">{ocrWarning}</div>}
        {done && !error && <div className="text-[12.5px] text-emerald-600">{t('expenses.registered')}</div>}

        <button
          onClick={submit}
          disabled={!canSubmit}
          className="h-11 w-fit rounded-lg bg-primary px-6 text-[13.5px] font-bold text-primary-foreground disabled:opacity-40"
        >
          {submitting ? t('common.registering') : t('common.recordButton')}
        </button>
      </div>
    </div>
  );
}

// 買掛サマリ (仕入れ先別) (2026-10-24 追加)。
// Tom「現在買掛金額は合計しかわかりません。なので業者別でわかるようにしてください。そして
// 支払いをしたらまとめて完了できるようにしてください」への対応。期間を問わず全ての未払い経費
// (買掛) を仕入れ先ごとにグルーピングして合計を出し、1つの仕入れ先への支払いをまとめて
// 精算できるようにする (1件ずつ ExpenseReport の「精算する」ボタンを押す必要がなくなる)。
function PayablesByVendorCard({ refreshKey, onChanged }: { refreshKey: number; onChanged: () => void }) {
  const { t } = useLanguage();
  const [rows, setRows] = useState<ExpenseRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [settlePaidFrom, setSettlePaidFrom] = useState<Record<string, ExpensePaidFrom>>({});
  const [settlingKey, setSettlingKey] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    listExpenses({ status: 'unpaid' })
      .then(setRows)
      .catch((err) => setError(err instanceof PosExpenseApiError ? err.message : t('expenses.payablesLoadError')));
  }, [t]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const groups = useMemo(() => {
    const map = new Map<string, { key: string; label: string; total: number; items: ExpenseRecord[] }>();
    for (const r of rows ?? []) {
      const key = r.vendor?.trim() || '';
      const g = map.get(key) ?? { key, label: key || t('expenses.payablesVendorUnset'), total: 0, items: [] };
      g.total += r.amountUsd;
      g.items.push(r);
      map.set(key, g);
    }
    return Array.from(map.values()).sort((a, b) => b.total - a.total);
  }, [rows, t]);

  const grandTotal = useMemo(() => groups.reduce((sum, g) => sum + g.total, 0), [groups]);

  async function handleSettleGroup(group: { key: string; label: string; total: number; items: ExpenseRecord[] }) {
    const paidFrom = settlePaidFrom[group.key] ?? 'other';
    const confirmed = confirm(
      t('expenses.payablesSettleConfirm', { vendor: group.label, count: group.items.length, amount: group.total.toFixed(2) }),
    );
    if (!confirmed) return;
    setSettlingKey(group.key);
    setError(null);
    try {
      await bulkSettleExpenses(group.items.map((item) => item.id), paidFrom);
      load();
      onChanged();
    } catch (err) {
      setError(err instanceof PosExpenseApiError ? err.message : t('expenses.payablesSettleError'));
    } finally {
      setSettlingKey(null);
    }
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
        <div className="text-[13.5px] font-semibold">{t('expenses.payablesByVendorTitle')}</div>
        {rows && (
          <div className="text-[12.5px]">
            {t('expenses.payablesTotalLabel')} <span className="font-semibold text-amber-600">${grandTotal.toFixed(2)}</span>
          </div>
        )}
      </div>

      {error && <div className="mb-2 text-[12.5px] text-destructive">{error}</div>}
      {!rows && <div className="text-[12.5px] text-muted-foreground">{t('common.loadingEllipsis')}</div>}
      {rows && groups.length === 0 && <div className="text-[12.5px] text-muted-foreground">{t('expenses.payablesNone')}</div>}

      <div className="flex flex-col gap-2.5">
        {groups.map((g) => {
          const isOpen = !!expanded[g.key];
          return (
            <div key={g.key || '(none)'} className="rounded-lg border border-border px-3.5 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[13px]">
                  <span className="font-semibold">{g.label}</span>
                  <span className="ml-2 text-muted-foreground">{t('expenses.masterCountLabel', { count: g.items.length })}</span>
                  <span className="ml-2 font-semibold text-amber-600">${g.total.toFixed(2)}</span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setExpanded((prev) => ({ ...prev, [g.key]: !prev[g.key] }))}
                    className="rounded-md border border-border px-2 py-1 text-[11.5px] font-semibold"
                  >
                    {isOpen ? t('expenses.payablesHideDetails') : t('expenses.payablesShowDetails')}
                  </button>
                  <select
                    value={settlePaidFrom[g.key] ?? 'other'}
                    onChange={(e) => setSettlePaidFrom((prev) => ({ ...prev, [g.key]: e.target.value as ExpensePaidFrom }))}
                    className="h-7 rounded-md border border-border px-1.5 text-[11px]"
                  >
                    <option value="other">{t('expenses.settleWithOther')}</option>
                    <option value="register_cash">{t('expenses.settleWithRegisterCash')}</option>
                  </select>
                  <button
                    onClick={() => handleSettleGroup(g)}
                    disabled={settlingKey === g.key}
                    className="rounded-md border border-emerald-600 px-2 py-1 text-[11.5px] font-semibold text-emerald-700 disabled:opacity-60"
                  >
                    {settlingKey === g.key ? t('common.saving') : t('expenses.payablesSettleAllButton')}
                  </button>
                </div>
              </div>
              {isOpen && (
                <div className="mt-2 flex flex-col gap-1.5 border-t border-border pt-2">
                  {g.items.map((item) => (
                    <div key={item.id} className="flex items-center justify-between text-[12px] text-muted-foreground">
                      <span>
                        {item.date} ・ {item.category}
                        {item.note && ` ・ ${item.note}`}
                      </span>
                      <span className="font-semibold text-foreground">${item.amountUsd.toFixed(2)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ExpenseReport({ refreshKey, onChanged }: { refreshKey: number; onChanged: () => void }) {
  const { t, lang } = useLanguage();
  const me = useStaff();
  const [from, setFrom] = useState(() => todayIso().slice(0, 8) + '01');
  const [to, setTo] = useState(todayIso());
  const [statusFilter, setStatusFilter] = useState<'all' | ExpensePaymentStatus>('all');
  const [rows, setRows] = useState<ExpenseRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    listExpenses({ from, to, status: statusFilter === 'all' ? undefined : statusFilter })
      .then(setRows)
      .catch((err) => setError(err instanceof PosExpenseApiError ? err.message : t('expenses.listLoadError')));
  }, [from, to, statusFilter, t]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const total = useMemo(() => (rows ?? []).reduce((sum, r) => sum + r.amountUsd, 0), [rows]);
  const unpaidTotal = useMemo(() => (rows ?? []).filter((r) => r.paymentStatus === 'unpaid').reduce((sum, r) => sum + r.amountUsd, 0), [rows]);

  // 精算時に初めて現金 (または他の方法) が動くため、支払い元をここで選ばせる
  // (2026-09-02 追加。現金残高計算のため — 行ごとに選択を保持する)。
  const [settlePaidFrom, setSettlePaidFrom] = useState<Record<string, ExpensePaidFrom>>({});

  async function handleSettle(id: string) {
    try {
      await settleExpense(id, settlePaidFrom[id] ?? 'other');
      load();
      onChanged();
    } catch (err) {
      setError(err instanceof PosExpenseApiError ? err.message : t('expenses.settleError'));
    }
  }

  async function handleDelete(id: string) {
    if (!confirm(t('expenses.deleteConfirm'))) return;
    try {
      await deleteExpense(id);
      load();
      onChanged();
    } catch (err) {
      setError(err instanceof PosExpenseApiError ? err.message : t('common.deleteError'));
    }
  }

  function handleCsvExport() {
    if (!rows || rows.length === 0) return;
    downloadCsv(
      `${t('expenses.csvFilename')}_${from}_${to}`,
      [
        t('common.dateLabel'),
        t('expenses.csvAmount'),
        t('expenses.categoryLabel'),
        t('expenses.csvVendor'),
        t('expenses.csvNote'),
        t('expenses.csvPaymentStatus'),
        t('expenses.csvSettledDate'),
        t('expenses.paidFromLabel'),
      ],
      rows.map((r) => [
        r.date,
        r.amountUsd.toFixed(2),
        r.category,
        r.vendor ?? '',
        r.note ?? '',
        r.paymentStatus === 'paid' ? t('expenses.paidStatus') : t('expenses.unpaidBadge'),
        r.paidAt ? r.paidAt.slice(0, 10) : '',
        r.paymentStatus === 'paid' ? (r.paidFrom === 'register_cash' ? t('expenses.paidFromRegisterCash') : t('expenses.paidFromOtherShort')) : '',
      ]),
    );
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5 print:border-0 print:p-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5 print:hidden">
        <div className="text-[13.5px] font-semibold">{t('expenses.reportTitle')}</div>
        <div className="flex flex-wrap items-center gap-2">
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-9 rounded-lg border border-border px-2.5 text-[12.5px]" />
          <span className="text-[12px] text-muted-foreground">〜</span>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="h-9 rounded-lg border border-border px-2.5 text-[12.5px]" />
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as 'all' | ExpensePaymentStatus)} className="h-9 rounded-lg border border-border px-2 text-[12.5px]">
            <option value="all">{t('expenses.filterAll')}</option>
            <option value="paid">{t('expenses.paidStatus')}</option>
            <option value="unpaid">{t('expenses.filterUnpaidOnly')}</option>
          </select>
          <button onClick={load} className="h-9 rounded-lg border border-border px-3 text-[12.5px] font-semibold">
            {t('common.refresh')}
          </button>
          <button
            onClick={handleCsvExport}
            disabled={!rows || rows.length === 0}
            className="h-9 rounded-lg border border-border px-3 text-[12.5px] font-semibold disabled:opacity-50"
          >
            {t('common.csvExportButton')}
          </button>
          <button
            onClick={() => printReport(`${t('expenses.csvFilename')}_${from}_${to}`)}
            disabled={!rows || rows.length === 0}
            className="h-9 rounded-lg bg-primary px-3 text-[12.5px] font-semibold text-primary-foreground disabled:opacity-50"
          >
            {t('common.pdfExportButton')}
          </button>
        </div>
      </div>

      {/* 印刷時のみ表示するヘッダー (店名・期間・絞り込み条件・出力日時) */}
      <div className="hidden print:mb-4 print:block">
        <div className="text-[16px] font-bold">{t('expenses.reportTitle')}{me.store_name ? ` — ${me.store_name}` : ''}</div>
        <div className="text-[12px] text-muted-foreground">
          {t('common.printHeaderPeriod', { from, to })} ・ {t('expenses.printHeaderStatus', { status: statusFilter === 'all' ? t('expenses.filterAll') : statusFilter === 'paid' ? t('expenses.paidStatus') : t('expenses.filterUnpaidOnly') })} ・{' '}
          {t('common.printHeaderGenerated', { datetime: new Date().toLocaleString(localeForLang(lang)) })}
        </div>
      </div>

      {rows && (
        <div className="mb-3 flex gap-5 rounded-lg bg-secondary/40 px-4 py-2.5 text-[12.5px] print:rounded-none print:bg-transparent print:px-0">
          <div>
            {t('expenses.totalLabel')} <span className="font-semibold">${total.toFixed(2)}</span>
          </div>
          <div>
            {t('expenses.unpaidTotalLabel')} <span className="font-semibold text-amber-600">${unpaidTotal.toFixed(2)}</span>
          </div>
        </div>
      )}

      {error && <div className="mb-2 text-[12.5px] text-destructive print:hidden">{error}</div>}
      {!rows && <div className="text-[12.5px] text-muted-foreground">{t('common.loadingEllipsis')}</div>}
      {rows?.length === 0 && <div className="text-[12.5px] text-muted-foreground">{t('expenses.noRecordsForFilter')}</div>}

      <div className="flex flex-col gap-2 print:gap-1.5">
        {rows?.map((r) => (
          <div key={r.id} className="rounded-lg border border-border px-3.5 py-2.5 print:rounded-none print:border-0 print:border-b print:px-0 print:py-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 text-[13px]">
                {r.receiptImageUrl && (
                  <a href={r.receiptImageUrl} target="_blank" rel="noopener noreferrer" className="print:hidden">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={r.receiptImageUrl} alt={t('expenses.receiptAlt')} className="h-9 w-9 rounded-md border border-border object-cover" />
                  </a>
                )}
                <span>
                  <span className="font-semibold">${r.amountUsd.toFixed(2)}</span>
                  <span className="ml-2 text-muted-foreground">
                    {r.date} ・ {r.category}
                    {r.vendor && ` ・ ${r.vendor}`}
                  </span>
                  {r.paymentStatus === 'unpaid' ? (
                    <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10.5px] font-semibold text-amber-700">{t('expenses.unpaidBadge')}</span>
                  ) : (
                    <span className="ml-2 rounded-full bg-emerald-100 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700 print:hidden">{t('expenses.paidStatus')}</span>
                  )}
                  {r.paymentStatus === 'paid' && r.paidFrom === 'register_cash' && (
                    <span className="ml-2 rounded-full bg-secondary px-2 py-0.5 text-[10.5px] font-semibold text-muted-foreground print:hidden">{t('expenses.registerCashBadge')}</span>
                  )}
                </span>
              </div>
              <div className="flex items-center gap-2 print:hidden">
                {r.paymentStatus === 'unpaid' && (
                  <>
                    <select
                      value={settlePaidFrom[r.id] ?? 'other'}
                      onChange={(e) => setSettlePaidFrom((prev) => ({ ...prev, [r.id]: e.target.value as ExpensePaidFrom }))}
                      className="h-7 rounded-md border border-border px-1.5 text-[11px]"
                    >
                      <option value="other">{t('expenses.settleWithOther')}</option>
                      <option value="register_cash">{t('expenses.settleWithRegisterCash')}</option>
                    </select>
                    <button onClick={() => handleSettle(r.id)} className="rounded-md border border-emerald-600 px-2 py-1 text-[11.5px] font-semibold text-emerald-700">
                      {t('expenses.settleButton')}
                    </button>
                  </>
                )}
                <button onClick={() => setEditingId((v) => (v === r.id ? null : r.id))} className="rounded-md border border-border px-2 py-1 text-[11.5px] font-semibold">
                  {t('common.edit')}
                </button>
                <button onClick={() => handleDelete(r.id)} className="rounded-md border border-border px-2 py-1 text-[11.5px] font-semibold text-destructive">
                  {t('common.delete')}
                </button>
              </div>
            </div>
            {r.note && <div className="mt-1.5 text-[11.5px] text-muted-foreground">{t('expenses.noteLine', { note: r.note })}</div>}
            {editingId === r.id && (
              <ExpenseEditForm
                record={r}
                onDone={() => {
                  setEditingId(null);
                  load();
                  onChanged();
                }}
                onCancel={() => setEditingId(null)}
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function ExpenseEditForm({ record, onDone, onCancel }: { record: ExpenseRecord; onDone: () => void; onCancel: () => void }) {
  const { t } = useLanguage();
  const [date, setDate] = useState(record.date);
  const [amount, setAmount] = useState(String(record.amountUsd));
  const [category, setCategory] = useState(record.category);
  const [vendor, setVendor] = useState(record.vendor ?? '');
  const [note, setNote] = useState(record.note ?? '');
  const [paidFrom, setPaidFrom] = useState<ExpensePaidFrom>(record.paidFrom);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receiptUrl, setReceiptUrl] = useState(record.receiptImageUrl);
  const [deletingPhoto, setDeletingPhoto] = useState(false);

  async function save() {
    const amountNum = Number(amount);
    if (!date || !(amountNum > 0) || !category.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await updateExpense(record.id, {
        date,
        amountUsd: amountNum,
        category: category.trim(),
        vendor: vendor.trim() || null,
        note: note.trim() || null,
        paidFrom: record.paymentStatus === 'paid' ? paidFrom : undefined,
      });
      onDone();
    } catch (err) {
      setError(err instanceof PosExpenseApiError ? err.message : t('common.saveError'));
    } finally {
      setSaving(false);
    }
  }

  async function removePhoto() {
    if (!confirm(t('expenses.deletePhotoConfirm'))) return;
    setDeletingPhoto(true);
    setError(null);
    try {
      await deleteExpenseReceipt(record.id);
      setReceiptUrl(null);
    } catch (err) {
      setError(err instanceof PosExpenseApiError ? err.message : t('expenses.deletePhotoError'));
    } finally {
      setDeletingPhoto(false);
    }
  }

  return (
    <div className="mt-2.5 flex flex-col gap-2 border-t border-border pt-2.5 print:hidden">
      <div className="flex flex-wrap gap-2.5">
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="h-9 rounded-lg border border-border px-2.5 text-[12.5px]" />
        <input type="number" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className="h-9 w-28 rounded-lg border border-border px-2.5 text-[12.5px]" />
        <input value={category} onChange={(e) => setCategory(e.target.value)} placeholder={t('expenses.categoryLabel')} className="h-9 w-32 rounded-lg border border-border px-2.5 text-[12.5px]" />
        <input value={vendor} onChange={(e) => setVendor(e.target.value)} placeholder={t('expenses.vendorOptionalPlaceholder')} className="h-9 w-36 rounded-lg border border-border px-2.5 text-[12.5px]" />
      </div>
      <input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('common.notePlaceholder')} className="h-9 rounded-lg border border-border px-2.5 text-[12.5px]" />
      {record.paymentStatus === 'paid' && (
        <div className="flex items-center gap-4">
          <span className="text-[11px] text-muted-foreground">{t('expenses.paidFromLabel')}</span>
          <label className="flex items-center gap-1.5 text-[12px]">
            <input type="radio" checked={paidFrom === 'register_cash'} onChange={() => setPaidFrom('register_cash')} />
            {t('expenses.paidFromRegisterCash')}
          </label>
          <label className="flex items-center gap-1.5 text-[12px]">
            <input type="radio" checked={paidFrom === 'other'} onChange={() => setPaidFrom('other')} />
            {t('expenses.paidFromOtherShort')}
          </label>
        </div>
      )}
      {receiptUrl && (
        <div className="flex items-center gap-2.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={receiptUrl} alt={t('expenses.receiptAlt')} className="h-16 w-16 rounded-md border border-border object-cover" />
          <button onClick={removePhoto} disabled={deletingPhoto} className="rounded-md border border-border px-2.5 py-1 text-[11.5px] font-semibold text-destructive disabled:opacity-60">
            {deletingPhoto ? t('expenses.deletingPhoto') : t('expenses.deletePhotoButton')}
          </button>
        </div>
      )}
      {error && <div className="text-[11.5px] text-destructive">{error}</div>}
      <div className="flex gap-2">
        <button onClick={save} disabled={saving} className="h-9 rounded-lg bg-primary px-3.5 text-[12px] font-semibold text-primary-foreground disabled:opacity-60">
          {saving ? t('common.saving') : t('common.save')}
        </button>
        <button onClick={onCancel} className="h-9 rounded-lg border border-border px-3.5 text-[12px] font-semibold">
          {t('common.cancel')}
        </button>
      </div>
    </div>
  );
}

function MasterListsSection({
  vendors,
  categories,
  onChanged,
}: {
  vendors: ExpenseVendor[];
  categories: ExpenseCategory[];
  onChanged: () => void;
}) {
  const { t } = useLanguage();
  return (
    <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
      <MasterListCard
        title={t('expenses.vendorMasterTitle')}
        items={vendors}
        placeholder={t('expenses.vendorMasterPlaceholder')}
        onAdd={(name) => createExpenseVendor(name)}
        onDelete={(id) => deleteExpenseVendor(id)}
        onChanged={onChanged}
      />
      <MasterListCard
        title={t('expenses.categoryMasterTitle')}
        items={categories}
        placeholder={t('expenses.categoryMasterPlaceholder')}
        onAdd={(name) => createExpenseCategory(name)}
        onDelete={(id) => deleteExpenseCategory(id)}
        onChanged={onChanged}
      />
    </div>
  );
}

function MasterListCard({
  title,
  items,
  placeholder,
  onAdd,
  onDelete,
  onChanged,
}: {
  title: string;
  items: { id: string; name: string }[];
  placeholder: string;
  onAdd: (name: string) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  onChanged: () => void;
}) {
  const { t } = useLanguage();
  const [newName, setNewName] = useState('');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 仕入れ先マスタが約180件になった (2026-09-05) ため、探しやすいよう検索を追加。
  // 件数が少ない (費目マスタ等) 場合は検索欄が邪魔にならないよう、一定件数を超えた時だけ表示する。
  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? items.filter((item) => item.name.toLowerCase().includes(q)) : items;
  }, [items, search]);

  async function add() {
    const name = newName.trim();
    if (!name) return;
    setBusy(true);
    setError(null);
    try {
      await onAdd(name);
      setNewName('');
      onChanged();
    } catch (err) {
      setError(err instanceof PosExpenseApiError ? err.message : t('common.addError'));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    setError(null);
    try {
      await onDelete(id);
      onChanged();
    } catch (err) {
      setError(err instanceof PosExpenseApiError ? err.message : t('common.deleteError'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="text-[13px] font-semibold">{title}</div>
        <div className="text-[11px] text-muted-foreground">{t('expenses.masterCountLabel', { count: String(items.length) })}</div>
      </div>
      {items.length > 8 && (
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('expenses.masterSearchPlaceholder')}
          className="mb-2 h-9 w-full rounded-lg border border-border px-2.5 text-[12.5px]"
        />
      )}
      {error && <div className="mb-2 text-[11.5px] text-destructive">{error}</div>}
      <div className="mb-2.5 flex max-h-72 flex-col gap-1.5 overflow-y-auto">
        {filteredItems.map((item) => (
          <div key={item.id} className="flex items-center justify-between rounded-lg border border-border px-3 py-1.5 text-[12.5px]">
            {item.name}
            <button disabled={busy} onClick={() => remove(item.id)} className="ml-2 shrink-0 text-[11px] font-semibold text-destructive disabled:opacity-50">
              {t('common.delete')}
            </button>
          </div>
        ))}
        {filteredItems.length === 0 && (
          <div className="text-[11.5px] text-muted-foreground">{search ? t('expenses.masterNoMatches') : t('expenses.masterEmpty')}</div>
        )}
      </div>
      <div className="flex gap-2">
        <input
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder={placeholder}
          disabled={busy}
          className="h-9 flex-1 rounded-lg border border-border px-2.5 text-[12.5px] disabled:opacity-60"
        />
        <button disabled={busy || !newName.trim()} onClick={add} className="h-9 rounded-lg bg-primary px-3.5 text-[12px] font-semibold text-primary-foreground disabled:opacity-60">
          {t('common.add')}
        </button>
      </div>
    </div>
  );
}
