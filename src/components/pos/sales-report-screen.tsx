'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useStaff } from './staff-context';
import {
  getDailySales,
  getTableSalesReport,
  getVoidHistory,
  voidOrder,
  updateOrderPaymentMethod,
  updateOrderDiscount,
  PosSalesReportApiError,
  type DailySales,
  type TableSalesReport,
  type VoidHistory,
} from '@/lib/sales-report-client';
import { listPaymentMethods, PosPrinterApiError } from '@/lib/printer-client';
import type { PaymentMethodConfig } from '@/lib/pos-types';
import { downloadCsv } from '@/lib/csv-export';
import { LanguageProvider, useLanguage, STAFF_LANGUAGE_STORAGE_KEY } from './language-context';
import { ClosingReportSection } from './closing-report-section';

// 売上レポート画面 (2026-09-02 追加)。Tom「月間日々売上・日々のテーブルごとの詳細（金額、
// 国籍、人数、単価）が出るようにしてダウンロードできるように」への対応。AI分析 (/pos/insights)
// とは別画面として新設した (Tom確認済み)。owner/manager限定 (店舗の売上が見える情報のため)。
//
// 決済方法別合計 + 会計ごとの決済方法表示・修正 (2026-10-17 追加)。Tom「売上レポートに
// 支払い別の合計を出してほしいです。会計履歴になにで決済したかもわかるようにしてください。
// これを遡ってスタッフが支払い方法を編集できますか？」への対応。「紙レシートでもらう」が
// 選択中の決済方法を無視して常に現金記録していた設計バグ (pos-app.tsx で別途修正) により
// 既に記録されてしまった過去の会計を、ここから修正できるようにする。

function currentMonth() {
  return new Date().toISOString().slice(0, 7);
}

export function SalesReportScreen() {
  return (
    <LanguageProvider storageKey={STAFF_LANGUAGE_STORAGE_KEY} defaultLang="ja">
      <SalesReportScreenInner />
    </LanguageProvider>
  );
}

function SalesReportScreenInner() {
  const { t } = useLanguage();
  const router = useRouter();
  const me = useStaff();
  const isPosNative = me.authMode === 'pos_native';
  const canManage = me.role === 'owner' || me.role === 'manager';

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-background">
      <div className="flex flex-shrink-0 items-center gap-3 border-b border-border px-5 py-3">
        <button onClick={() => router.push('/pos')} className="flex h-9 items-center rounded-lg border border-border bg-card px-3 text-[13px] font-semibold">
          ← {t('common.backToRegister')}
        </button>
        <div className="text-[15px] font-bold">{t('salesReport.title')}</div>
      </div>
      <div className="flex-1 overflow-auto p-5">
        <div className="mx-auto flex max-w-[980px] flex-col gap-6">
          {!isPosNative ? (
            <PosNativeOnlyNotice />
          ) : !canManage ? (
            <div className="rounded-xl border border-border bg-card p-5 text-[13px] text-muted-foreground">{t('common.managerOnly')}</div>
          ) : (
            <SalesReportPanel />
          )}
        </div>
      </div>
    </div>
  );
}

function PosNativeOnlyNotice() {
  const { t } = useLanguage();
  return (
    <div className="rounded-xl border-2 border-amber-300 bg-amber-50 p-5 text-amber-900">
      <p className="mb-2 font-bold">{t('common.posNativeOnlyTitle')}</p>
      <p className="mb-3 text-[13px] leading-relaxed">{t('common.posNativeOnlyBody')}</p>
      <a href="/login" className="inline-flex h-10 items-center rounded-full bg-primary px-5 text-[13px] font-bold text-primary-foreground shadow-md">
        {t('common.posNativeOnlyLoginLink')}
      </a>
    </div>
  );
}

function SalesReportPanel() {
  const { t, lang } = useLanguage();
  const [month, setMonth] = useState(currentMonth());
  const [daily, setDaily] = useState<DailySales | null>(null);
  const [tables, setTables] = useState<TableSalesReport | null>(null);
  const [voidHistory, setVoidHistory] = useState<VoidHistory | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 会計取消 (2026-09-20 追加)。取消対象の orderId を保持している間だけ確認モーダルを表示する。
  const [voidTarget, setVoidTarget] = useState<string | null>(null);
  // 決済方法の遡及修正 (2026-10-17 追加)。修正対象の orderId を保持している間だけモーダルを表示する。
  const [paymentMethodEditTarget, setPaymentMethodEditTarget] = useState<string | null>(null);
  // 会計済みの割引の修正 (2026-12-25 追加)。
  const [discountEditTarget, setDiscountEditTarget] = useState<string | null>(null);

  const reload = useCallback(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([getDailySales(month), getTableSalesReport(month), getVoidHistory(month)])
      .then(([d, tbl, v]) => {
        if (cancelled) return;
        setDaily(d);
        setTables(tbl);
        setVoidHistory(v);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof PosSalesReportApiError ? err.message : t('salesReport.loadError'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [month, t]);

  useEffect(() => reload(), [reload]);

  function formatEthnicityBreakdown(totals: { label: string; count: number }[]): string {
    return totals.length > 0 ? totals.map((e) => `${e.label}${e.count}`).join(' / ') : t('salesReport.notRecorded');
  }

  // 時間帯名の表示 (2026-10-04 追加)。設定画面でTomが入力したlabelEn/labelKmがあれば
  // 現在のUI表示言語に応じて使う (無ければ日本語のlabelをそのまま表示)。
  function periodLabel(p: { label: string; labelEn?: string; labelKm?: string }): string {
    if (lang === 'en') return p.labelEn?.trim() || p.label;
    if (lang === 'km') return p.labelKm?.trim() || p.label;
    return p.label;
  }

  function handleDailyCsvExport() {
    if (!daily || daily.days.length === 0) return;
    const periods = daily.timePeriods;
    const methods = daily.paymentMethods ?? [];
    downloadCsv(
      `${t('salesReport.dailyCsvFilename')}_${month}`,
      [
        t('salesReport.csvDate'),
        t('salesReport.csvSalesUsd'),
        ...methods,
        t('salesReport.csvOrderCount'),
        t('salesReport.csvGuestCount'),
        t('salesReport.csvPartyCount'),
        t('salesReport.csvEthnicityBreakdown'),
        ...periods.map((p) => periodLabel(p)),
      ],
      daily.days.map((d) => [
        d.date,
        d.total.toFixed(2),
        ...methods.map((m) => (d.paymentMethodTotals?.[m] ?? 0).toFixed(2)),
        d.orderCount,
        d.guestCount,
        d.partyCount,
        formatEthnicityBreakdown(d.ethnicityTotals),
        ...periods.map((p) => {
          const match = d.timePeriodSales.find((x) => x.id === p.id);
          return match ? match.total.toFixed(2) : '0.00';
        }),
      ]),
    );
  }

  function handleTablesCsvExport() {
    if (!tables || tables.rows.length === 0) return;
    downloadCsv(
      `${t('salesReport.tablesCsvFilename')}_${month}`,
      [
        t('salesReport.csvDate'),
        t('salesReport.csvTable'),
        t('salesReport.csvAmountUsd'),
        t('salesReport.csvEthnicity'),
        t('salesReport.csvPartySize'),
        t('salesReport.csvUnitPriceUsd'),
        t('salesReport.csvPaymentMethod'),
      ],
      tables.rows.map((r) => [
        r.date,
        r.tableCode,
        r.total.toFixed(2),
        r.ethnicity.map((e) => `${e.label}${e.count}`).join(' / '),
        r.partySize,
        r.unitPrice != null ? r.unitPrice.toFixed(2) : '',
        r.paymentMethods.join(' + ') || t('salesReport.notRecorded'),
      ]),
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-xl border border-border bg-card p-5">
        <div className="mb-3 text-[13.5px] font-semibold">{t('salesReport.targetMonth')}</div>
        <div className="flex flex-wrap items-center gap-2.5">
          <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="h-10 rounded-lg border border-border px-2.5 text-[13px]" />
        </div>
      </div>

      <ClosingReportSection month={month} />

      {error && <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-[13px] text-destructive">{error}</div>}
      {loading && <div className="text-[13px] text-muted-foreground">{t('common.loadingEllipsis')}</div>}

      {daily && !loading && (
        <div className="rounded-xl border border-border bg-card p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
            <div className="text-[13.5px] font-semibold">{t('salesReport.dailySalesTitle')}</div>
            <button
              onClick={handleDailyCsvExport}
              disabled={daily.days.length === 0}
              className="h-9 rounded-lg border border-border px-3 text-[12.5px] font-semibold disabled:opacity-50"
            >
              {t('salesReport.csvExportButton')}
            </button>
          </div>
          <div className="mb-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label={t('salesReport.monthTotalLabel')} value={`$${daily.monthTotal.toFixed(2)}`} />
            <Stat label={t('salesReport.orderCountLabel')} value={t('salesReport.orderCountValue', { count: daily.orderCount })} />
            <Stat label={t('salesReport.guestCountLabel')} value={t('salesReport.guestCountValue', { count: daily.guestCount })} />
            <Stat label={t('salesReport.partyCountLabel')} value={t('salesReport.partyCountValue', { count: daily.partyCount })} />
          </div>

          <div className="mb-3 rounded-lg border border-border bg-secondary/20 p-3">
            <div className="mb-1 text-[11px] text-muted-foreground">{t('salesReport.csvEthnicityBreakdown')}</div>
            <div className="text-[13px]">{formatEthnicityBreakdown(daily.ethnicityTotals)}</div>
          </div>

          <div className="mb-3">
            <div className="mb-1.5 text-[11px] text-muted-foreground">{t('salesReport.timePeriodSalesHeading')}</div>
            {daily.timePeriods.length === 0 ? (
              <div className="text-[12.5px] text-muted-foreground">{t('salesReport.noTimePeriods')}</div>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {daily.timePeriodSales.map((p) => (
                  <Stat key={p.id} label={`${periodLabel(p)} (${p.start}-${p.end})`} value={`$${p.total.toFixed(2)}`} />
                ))}
              </div>
            )}
          </div>

          {daily.days.length === 0 ? (
            <div className="text-[13px] text-muted-foreground">{t('salesReport.noDailyData')}</div>
          ) : (
            <div className="max-h-[320px] overflow-auto rounded-lg border border-border">
              <table className="w-full text-[12.5px]">
                <thead className="sticky top-0 bg-secondary/60">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold">{t('salesReport.csvDate')}</th>
                    <th className="px-3 py-2 text-right font-semibold">{t('salesReport.salesColumn')}</th>
                    {(daily.paymentMethods ?? []).map((m) => (
                      <th key={m} className="whitespace-nowrap px-3 py-2 text-right font-semibold">{m}</th>
                    ))}
                    <th className="px-3 py-2 text-right font-semibold">{t('salesReport.csvOrderCount')}</th>
                    <th className="px-3 py-2 text-right font-semibold">{t('salesReport.csvGuestCount')}</th>
                    <th className="px-3 py-2 text-right font-semibold">{t('salesReport.csvPartyCount')}</th>
                    <th className="px-3 py-2 text-left font-semibold">{t('salesReport.csvEthnicityBreakdown')}</th>
                    {daily.timePeriods.map((p) => (
                      <th key={p.id} className="px-3 py-2 text-right font-semibold">{periodLabel(p)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {daily.days.map((d) => (
                    <tr key={d.date} className="border-t border-border">
                      <td className="px-3 py-2">{d.date}</td>
                      <td className="px-3 py-2 text-right font-semibold">${d.total.toFixed(2)}</td>
                      {(daily.paymentMethods ?? []).map((m) => {
                        const v = d.paymentMethodTotals?.[m] ?? 0;
                        return (
                          <td key={m} className={'px-3 py-2 text-right' + (v === 0 ? ' text-muted-foreground' : '')}>
                            ${v.toFixed(2)}
                          </td>
                        );
                      })}
                      <td className="px-3 py-2 text-right">{d.orderCount}</td>
                      <td className="px-3 py-2 text-right">{d.guestCount}</td>
                      <td className="px-3 py-2 text-right">{d.partyCount}</td>
                      <td className="px-3 py-2">{formatEthnicityBreakdown(d.ethnicityTotals)}</td>
                      {daily.timePeriods.map((p) => {
                        const match = d.timePeriodSales.find((x) => x.id === p.id);
                        return (
                          <td key={p.id} className="px-3 py-2 text-right">
                            ${(match?.total ?? 0).toFixed(2)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tables && !loading && tables.paymentMethodTotals.length > 0 && (
        <div className="rounded-xl border border-border bg-card p-5">
          <div className="mb-3 text-[13.5px] font-semibold">{t('salesReport.paymentMethodTotalsTitle')}</div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {tables.paymentMethodTotals.map((pm) => (
              <Stat key={pm.method} label={pm.method} value={`$${pm.total.toFixed(2)}`} />
            ))}
          </div>
        </div>
      )}

      {tables && !loading && (
        <div className="rounded-xl border border-border bg-card p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
            <div className="text-[13.5px] font-semibold">{t('salesReport.tableDetailTitle')}</div>
            <button
              onClick={handleTablesCsvExport}
              disabled={tables.rows.length === 0}
              className="h-9 rounded-lg border border-border px-3 text-[12.5px] font-semibold disabled:opacity-50"
            >
              {t('salesReport.csvExportButton')}
            </button>
          </div>
          <p className="mb-3 text-[11.5px] text-muted-foreground">{t('salesReport.tableDetailNote')}</p>
          {tables.rows.length === 0 ? (
            <div className="text-[13px] text-muted-foreground">{t('salesReport.noTableData')}</div>
          ) : (
            <div className="max-h-[420px] overflow-auto rounded-lg border border-border">
              <table className="w-full text-[12.5px]">
                <thead className="sticky top-0 bg-secondary/60">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold">{t('salesReport.csvDate')}</th>
                    <th className="px-3 py-2 text-left font-semibold">{t('salesReport.csvTable')}</th>
                    <th className="px-3 py-2 text-right font-semibold">{t('salesReport.amountColumn')}</th>
                    <th className="px-3 py-2 text-left font-semibold">{t('salesReport.csvEthnicity')}</th>
                    <th className="px-3 py-2 text-right font-semibold">{t('salesReport.csvPartySize')}</th>
                    <th className="px-3 py-2 text-right font-semibold">{t('salesReport.unitPriceColumn')}</th>
                    <th className="px-3 py-2 text-left font-semibold">{t('salesReport.paymentMethodColumn')}</th>
                    <th className="px-3 py-2 text-right font-semibold">{t('salesReport.voidActionColumn')}</th>
                  </tr>
                </thead>
                <tbody>
                  {tables.rows.map((r) => (
                    <tr key={r.orderId} className="border-t border-border">
                      <td className="px-3 py-2">{r.date}</td>
                      <td className="px-3 py-2">{r.tableCode}</td>
                      <td className="px-3 py-2 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <span>${r.total.toFixed(2)}</span>
                          {r.paymentMethodEditable && (
                            <button
                              onClick={() => setDiscountEditTarget(r.orderId)}
                              className="h-6 rounded-md border border-border px-1.5 text-[11px] font-semibold text-muted-foreground hover:bg-secondary"
                            >
                              {t('salesReport.discountEditButton')}
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2">{r.ethnicity.length > 0 ? r.ethnicity.map((e) => `${e.label}${e.count}`).join(' / ') : t('salesReport.notRecorded')}</td>
                      <td className="px-3 py-2 text-right">{r.partySize}</td>
                      <td className="px-3 py-2 text-right">{r.unitPrice != null ? `$${r.unitPrice.toFixed(2)}` : '-'}</td>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1.5">
                          <span>{r.paymentMethods.length > 0 ? r.paymentMethods.join(' + ') : t('salesReport.notRecorded')}</span>
                          {r.paymentMethodEditable && (
                            <button
                              onClick={() => setPaymentMethodEditTarget(r.orderId)}
                              className="h-6 rounded-md border border-border px-1.5 text-[11px] font-semibold text-muted-foreground hover:bg-secondary"
                              title={t('salesReport.paymentMethodEditButton')}
                            >
                              {t('salesReport.paymentMethodEditButton')}
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <button
                          onClick={() => setVoidTarget(r.orderId)}
                          className="h-7 rounded-md border border-destructive/40 px-2.5 text-[11.5px] font-semibold text-destructive hover:bg-destructive/5"
                        >
                          {t('salesReport.voidButton')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {voidHistory && !loading && (
        <div className="rounded-xl border border-border bg-card p-5">
          <div className="mb-3 text-[13.5px] font-semibold">{t('salesReport.voidHistoryTitle')}</div>
          <p className="mb-3 text-[11.5px] text-muted-foreground">{t('salesReport.voidHistoryNote')}</p>
          {voidHistory.rows.length === 0 ? (
            <div className="text-[13px] text-muted-foreground">{t('salesReport.noVoidHistory')}</div>
          ) : (
            <div className="max-h-[320px] overflow-auto rounded-lg border border-border">
              <table className="w-full text-[12.5px]">
                <thead className="sticky top-0 bg-secondary/60">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold">{t('salesReport.voidHistoryAtColumn')}</th>
                    <th className="px-3 py-2 text-left font-semibold">{t('salesReport.voidHistoryTableColumn')}</th>
                    <th className="px-3 py-2 text-right font-semibold">{t('salesReport.voidHistoryAmountColumn')}</th>
                    <th className="px-3 py-2 text-left font-semibold">{t('salesReport.voidHistoryReasonColumn')}</th>
                    <th className="px-3 py-2 text-left font-semibold">{t('salesReport.voidHistoryByColumn')}</th>
                  </tr>
                </thead>
                <tbody>
                  {voidHistory.rows.map((v) => (
                    <tr key={v.id} className="border-t border-border">
                      <td className="px-3 py-2">{v.voidedAt}</td>
                      <td className="px-3 py-2">{v.tableCode}</td>
                      <td className="px-3 py-2 text-right">${v.voidedTotal.toFixed(2)}</td>
                      <td className="px-3 py-2">{v.reason || t('salesReport.voidHistoryNoReason')}</td>
                      <td className="px-3 py-2">{v.voidedByName ?? '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {voidTarget && <VoidOrderModal orderId={voidTarget} onClose={() => setVoidTarget(null)} onVoided={reload} />}
      {discountEditTarget && (
        <DiscountEditModal
          orderId={discountEditTarget}
          currentTotal={tables?.rows.find((r) => r.orderId === discountEditTarget)?.total ?? 0}
          onClose={() => setDiscountEditTarget(null)}
          onSaved={reload}
        />
      )}
      {paymentMethodEditTarget && (
        <PaymentMethodEditModal
          orderId={paymentMethodEditTarget}
          currentMethod={tables?.rows.find((r) => r.orderId === paymentMethodEditTarget)?.paymentMethods[0] ?? ''}
          onClose={() => setPaymentMethodEditTarget(null)}
          onSaved={reload}
        />
      )}
    </div>
  );
}

function VoidOrderModal({ orderId, onClose, onVoided }: { orderId: string; onClose: () => void; onVoided: () => void }) {
  const { t } = useLanguage();
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConfirm() {
    setSubmitting(true);
    setError(null);
    try {
      await voidOrder(orderId, reason.trim() || undefined);
      onVoided();
      onClose();
    } catch (err) {
      setError(err instanceof PosSalesReportApiError ? err.message : t('salesReport.voidError'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="w-full max-w-[420px] rounded-xl bg-card p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-2 text-[15px] font-bold">{t('salesReport.voidModalTitle')}</div>
        <p className="mb-4 text-[12.5px] leading-relaxed text-muted-foreground">{t('salesReport.voidModalBody')}</p>
        <label className="mb-1 block text-[12.5px] font-semibold">{t('salesReport.voidReasonLabel')}</label>
        <textarea
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={t('salesReport.voidReasonPlaceholder')}
          rows={2}
          className="mb-3 w-full resize-none rounded-lg border border-border p-2.5 text-[13px]"
        />
        {error && <div className="mb-3 text-[12.5px] text-destructive">{error}</div>}
        <div className="flex justify-end gap-2.5">
          <button onClick={onClose} disabled={submitting} className="h-9 rounded-lg border border-border px-3.5 text-[13px] font-semibold disabled:opacity-60">
            {t('common.cancel')}
          </button>
          <button
            onClick={handleConfirm}
            disabled={submitting}
            className="h-9 rounded-lg bg-destructive px-3.5 text-[13px] font-bold text-destructive-foreground disabled:opacity-60"
          >
            {submitting ? t('salesReport.voidSubmitting') : t('salesReport.voidConfirmButton')}
          </button>
        </div>
      </div>
    </div>
  );
}

// 決済方法の遡及修正モーダル (2026-10-17 追加)。支払いラインがちょうど1本の会計のみ対象
// (/api/orders/[id]/payment-method 参照)。店舗設定の決済方法一覧 (有効なもの) から選び直す。
function PaymentMethodEditModal({
  orderId,
  currentMethod,
  onClose,
  onSaved,
}: {
  orderId: string;
  currentMethod: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useLanguage();
  const [methods, setMethods] = useState<PaymentMethodConfig[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState(currentMethod);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    listPaymentMethods()
      .then((list) => {
        if (cancelled) return;
        const enabled = list.filter((m) => m.enabled).sort((a, b) => a.sortOrder - b.sortOrder);
        setMethods(enabled);
        if (!enabled.some((m) => m.name === currentMethod) && enabled.length > 0) {
          setSelected(enabled[0].name);
        }
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err instanceof PosPrinterApiError ? err.message : t('salesReport.paymentMethodLoadError'));
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleSave() {
    if (!selected || selected === currentMethod) {
      onClose();
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await updateOrderPaymentMethod(orderId, selected);
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof PosSalesReportApiError ? err.message : t('salesReport.paymentMethodSaveError'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="w-full max-w-[380px] rounded-xl bg-card p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-2 text-[15px] font-bold">{t('salesReport.paymentMethodEditTitle')}</div>
        <p className="mb-4 text-[12.5px] leading-relaxed text-muted-foreground">{t('salesReport.paymentMethodEditBody', { current: currentMethod || t('salesReport.notRecorded') })}</p>
        {loadError && <div className="mb-3 text-[12.5px] text-destructive">{loadError}</div>}
        <div className="mb-4 flex flex-col gap-1.5">
          {methods.map((m) => (
            <button
              key={m.id}
              onClick={() => setSelected(m.name)}
              className={
                'h-10 rounded-lg border-2 px-3 text-left text-[13px] font-semibold ' +
                (selected === m.name ? 'border-primary bg-primary/5 text-primary' : 'border-border text-foreground')
              }
            >
              {m.name}
            </button>
          ))}
        </div>
        {error && <div className="mb-3 text-[12.5px] text-destructive">{error}</div>}
        <div className="flex justify-end gap-2.5">
          <button onClick={onClose} disabled={submitting} className="h-9 rounded-lg border border-border px-3.5 text-[13px] font-semibold disabled:opacity-60">
            {t('common.cancel')}
          </button>
          <button
            onClick={handleSave}
            disabled={submitting || !selected}
            className="h-9 rounded-lg bg-primary px-3.5 text-[13px] font-bold text-primary-foreground disabled:opacity-60"
          >
            {submitting ? t('salesReport.paymentMethodSaving') : t('salesReport.paymentMethodSaveButton')}
          </button>
        </div>
      </div>
    </div>
  );
}

// 会計済み注文の割引の修正モーダル (2026-12-25 追加)。Tom「10%OFFだったのに割引し忘れた会計を訂正して」。
// ％引き / ＄引きを選んで入力する。支払いが1回の会計のみ (/api/orders/[id]/discount 参照)。
// 0 を入れると割引なしに戻る。
function DiscountEditModal({
  orderId,
  currentTotal,
  onClose,
  onSaved,
}: {
  orderId: string;
  currentTotal: number;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useLanguage();
  const [type, setType] = useState<'percent' | 'amount'>('percent');
  const [value, setValue] = useState('10');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const num = Number(value);
  const valid = value.trim() !== '' && Number.isFinite(num) && num >= 0 && (type === 'amount' || num <= 100);

  async function handleSave() {
    if (!valid) return;
    setSubmitting(true);
    setError(null);
    try {
      await updateOrderDiscount(orderId, type === 'percent' ? { percent: num } : { amountUsd: num });
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof PosSalesReportApiError ? err.message : t('common.saveError'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="w-full max-w-[380px] rounded-xl bg-card p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-2 text-[15px] font-bold">{t('salesReport.discountEditTitle')}</div>
        <p className="mb-4 text-[12.5px] leading-relaxed text-muted-foreground">
          {t('salesReport.discountEditBody', { total: currentTotal.toFixed(2) })}
        </p>
        <div className="mb-3 flex gap-2">
          {(['percent', 'amount'] as const).map((k) => (
            <button
              key={k}
              onClick={() => setType(k)}
              className={
                'h-9 flex-1 rounded-lg border-2 text-[13px] font-semibold ' +
                (type === k ? 'border-primary bg-primary/5 text-primary' : 'border-border text-foreground')
              }
            >
              {k === 'percent' ? t('salesReport.discountTypePercent') : t('salesReport.discountTypeAmount')}
            </button>
          ))}
        </div>
        <input
          type="number"
          min="0"
          step={type === 'percent' ? '1' : '0.01'}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="mb-4 h-10 w-full rounded-lg border border-border px-3 text-right text-[14px]"
        />
        {error && <div className="mb-3 text-[12.5px] text-destructive">{error}</div>}
        <div className="flex justify-end gap-2.5">
          <button onClick={onClose} disabled={submitting} className="h-9 rounded-lg border border-border px-3.5 text-[13px] font-semibold disabled:opacity-60">
            {t('common.cancel')}
          </button>
          <button
            onClick={handleSave}
            disabled={submitting || !valid}
            className="h-9 rounded-lg bg-primary px-3.5 text-[13px] font-bold text-primary-foreground disabled:opacity-60"
          >
            {submitting ? t('common.saving') : t('salesReport.discountSaveButton')}
          </button>
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border bg-secondary/20 p-3">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="text-[17px] font-bold">{value}</div>
    </div>
  );
}
