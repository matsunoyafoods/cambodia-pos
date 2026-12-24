'use client';

import { useEffect, useMemo, useState } from 'react';
import { getClosingReport, PosSalesReportApiError, saveClosingCarryForward, type ClosingReport } from '@/lib/sales-report-client';
import { downloadCsv } from '@/lib/csv-export';
import { useLanguage } from './language-context';

// レジ締め月報 (Cash Register Closing Report、2026-11-11 追加)。
// Tom「税理士がこの情報が入っていてほしい」→ 従来手作業で作っていた月報と同じ列で、
// POS のデータから毎月出力できるようにした。CSV (Excel) と 印刷/PDF の2形式で出力。
// 列見出し・曜日・タイトル行は画面の表示言語に合わせる (2026-11-11 Tom 指示)。日本語のときは
// 元の月報と同じ「英語 + 日本語」併記、その他の言語はその言語のみ。
// 2026-12-25 追加 (税理士の確認への対応):
// - 自動計算できない月の前月繰越を保存できる (次回から入力し直さなくてよい)。
// - 納金の入金先口座の列を追加。
// - 現金残高の起点の日は、実査で合わせた差額を不明金に含めて表示する (繰越 + Σ現金売上 − Σ納金 = 残高 が
//   月報の上でも成り立つように。以前は残高だけを起点の額に置き換えていたため、段差の理由が表に出なかった)。

const DOW_LOCALE: Record<string, string> = { ja: 'ja-JP', en: 'en-US', km: 'km-KH', zh: 'zh-CN', ko: 'ko-KR' };

function money(n: number | null | undefined, blankZero = true): string {
  if (n === null || n === undefined) return '';
  if (blankZero && Math.abs(n) < 0.005) return '';
  return (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);
}

type Row = {
  date: string;
  dow: string;
  open: number | null;
  final: number | null;
  cash: number;
  byMethod: Record<string, number>;
  total: number;
  unknown: number;
  netCash: number;
  deposit: number;
  depositTo: string;
  balance: number;
};

export function ClosingReportSection({ month }: { month: string }) {
  const { t, lang } = useLanguage();
  const [report, setReport] = useState<ClosingReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [carryDraft, setCarryDraft] = useState('0');
  const [note, setNote] = useState('');
  const [carrySaving, setCarrySaving] = useState(false);
  const [carrySaved, setCarrySaved] = useState(false);
  const [carryError, setCarryError] = useState<string | null>(null);

  useEffect(() => {
    setReport(null);
    setError(null);
    getClosingReport(month)
      .then((r) => {
        setReport(r);
        setCarryDraft((r.carryForward ?? 0).toFixed(2));
        setCarrySaved(r.carryForwardSource === 'saved');
        setCarryError(null);
      })
      .catch((err) => setError(err instanceof PosSalesReportApiError ? err.message : t('closingReport.loadError')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [month]);

  const carryForward = Number.isFinite(parseFloat(carryDraft)) ? parseFloat(carryDraft) : 0;

  const { rows, baselineAdjust } = useMemo((): { rows: Row[]; baselineAdjust: number | null } => {
    if (!report) return { rows: [], baselineAdjust: null };
    const dowFmt = new Intl.DateTimeFormat(DOW_LOCALE[lang] ?? 'en-US', { weekday: 'short', timeZone: 'UTC' });
    const r2 = (n: number) => Math.round(n * 100) / 100;
    let balance = carryForward;
    let adjust: number | null = null;
    const list = report.days.map((d) => {
      let unknown = d.unknown;
      let netCash = d.netCash;
      balance = r2(balance + d.netCash - d.deposit);
      if (report.baseline && d.date === report.baseline.asOfDate) {
        adjust = r2(report.baseline.amountUsd - balance);
        unknown = r2(unknown + adjust);
        netCash = r2(netCash + adjust);
        balance = report.baseline.amountUsd;
      }
      return {
        date: d.date,
        dow: dowFmt.format(new Date(`${d.date}T00:00:00Z`)),
        open: d.open,
        final: d.final,
        cash: d.cash,
        byMethod: d.byMethod,
        total: d.total,
        unknown,
        netCash,
        deposit: d.deposit,
        depositTo: (d.depositAccounts ?? []).join(', '),
        balance,
      };
    });
    return { rows: list, baselineAdjust: adjust };
  }, [report, carryForward, lang]);

  async function saveCarry() {
    setCarrySaving(true);
    setCarryError(null);
    try {
      await saveClosingCarryForward(month, carryForward);
      setCarrySaved(true);
    } catch (err) {
      setCarryError(err instanceof PosSalesReportApiError ? err.message : t('common.saveError'));
    } finally {
      setCarrySaving(false);
    }
  }

  if (error) {
    return (
      <div className="rounded-xl border border-border bg-card p-5 text-[12.5px] text-destructive">{error}</div>
    );
  }

  const methods = report?.methods ?? [];
  const cashLabel = report?.cashLabel ?? 'Cash';
  const headers = [
    t('closingReport.col.date'),
    t('closingReport.col.dow'),
    t('closingReport.col.open'),
    t('closingReport.col.final'),
    t('closingReport.col.cash', { name: cashLabel }),
    ...methods,
    t('closingReport.col.total'),
    t('closingReport.col.unknown'),
    t('closingReport.col.netCash'),
    t('closingReport.col.deposit'),
    t('closingReport.col.depositTo'),
    t('closingReport.col.balance'),
  ];
  const sum = (f: (r: Row) => number) => Math.round(rows.reduce((s, r) => s + f(r), 0) * 100) / 100;
  const totals = {
    cash: sum((r) => r.cash),
    byMethod: Object.fromEntries(methods.map((m) => [m, sum((r) => r.byMethod[m] ?? 0)])),
    total: sum((r) => r.total),
    unknown: sum((r) => r.unknown),
    netCash: sum((r) => r.netCash),
    deposit: sum((r) => r.deposit),
  };
  const endBalance = rows.length > 0 ? rows[rows.length - 1].balance : carryForward;

  function rowCells(r: Row): string[] {
    return [
      r.date.slice(5).replace('-', '/'),
      r.dow,
      money(r.open, false),
      money(r.final, false),
      money(r.cash),
      ...methods.map((m) => money(r.byMethod[m] ?? 0)),
      money(r.total),
      money(r.unknown),
      money(r.netCash, false),
      money(r.deposit),
      r.depositTo,
      money(r.balance, false),
    ];
  }
  function totalCells(): string[] {
    return [
      t('closingReport.col.totalRow'),
      '',
      '',
      '',
      money(totals.cash, false),
      ...methods.map((m) => money(totals.byMethod[m], false)),
      money(totals.total, false),
      money(totals.unknown, false),
      money(totals.netCash, false),
      money(totals.deposit, false),
      '',
      money(endBalance, false),
    ];
  }
  const [yy, mm] = month.split('-');
  const titleLine = t('closingReport.titleLine', {
    year: yy,
    month: String(Number(mm)),
    rate: String(report?.khrRate ?? ''),
    carry: money(carryForward, false),
  });

  const autoNotes: string[] = [];
  if (report?.baseline && baselineAdjust !== null && Math.abs(baselineAdjust) >= 0.005) {
    autoNotes.push(
      t('closingReport.baselineAdjustNote', {
        date: report.baseline.asOfDate.slice(5).replace('-', '/'),
        amount: money(baselineAdjust, false),
        balance: money(report.baseline.amountUsd, false),
      }),
    );
  }
  if (rows.some((r) => r.depositTo.split(', ').includes('?'))) autoNotes.push(t('closingReport.unknownAccountNote'));
  const allNotes = [...autoNotes, ...(note.trim() ? [`${t('closingReport.notePrefix')}: ${note.trim()}`] : [])];

  function exportCsv() {
    if (!report) return;
    const plain = (cells: string[]) => cells.map((c) => c.replace('$', ''));
    downloadCsv(
      `Cash_Register_Closing_Report_${month}`,
      [titleLine],
      [
        headers,
        ...rows.map((r) => plain(rowCells(r))),
        plain(totalCells()),
        ...allNotes.map((n) => [n]),
      ],
    );
  }

  function printReport() {
    if (!report) return;
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const th = headers.map((h) => `<th>${esc(h)}</th>`).join('');
    const body = rows
      .map((r) => `<tr>${rowCells(r).map((c, i) => `<td class="${i < 2 ? 'l' : ''}">${esc(c)}</td>`).join('')}</tr>`)
      .join('');
    const foot = `<tr class="tot">${totalCells().map((c, i) => `<td class="${i < 2 ? 'l' : ''}">${esc(c)}</td>`).join('')}</tr>`;
    const html = `<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8"><title>${esc(t('closingReport.title'))} ${month}</title>
<style>@page{size:A4 landscape;margin:8mm}body{font-family:-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;font-size:9px;color:#111}
h1{font-size:12px;margin:0 0 6px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #bbb;padding:2px 4px;text-align:right;white-space:nowrap}
th{background:#f3f3f3;font-size:8.5px;text-align:center;white-space:normal}td.l{text-align:left}tr.tot td{font-weight:bold;background:#fafafa}.note{margin-top:8px;font-size:10px;white-space:pre-wrap}</style>
</head><body><h1>${esc(titleLine)}</h1><table><thead><tr>${th}</tr></thead><tbody>${body}${foot}</tbody></table>
${allNotes.map((n) => `<div class="note">${esc(n)}</div>`).join('')}</body></html>`;
    const w = window.open('', '_blank');
    if (!w) return;
    w.document.write(html);
    w.document.close();
    w.focus();
    w.print();
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <div className="text-[13.5px] font-semibold">{t('closingReport.title')}</div>
        <div className="flex gap-2">
          <button
            onClick={exportCsv}
            disabled={!report}
            className="h-9 rounded-lg border border-border bg-card px-3 text-[12.5px] font-semibold disabled:opacity-50"
          >
            {t('closingReport.csvButton')}
          </button>
          <button
            onClick={printReport}
            disabled={!report}
            className="h-9 rounded-lg bg-primary px-3 text-[12.5px] font-semibold text-primary-foreground disabled:opacity-50"
          >
            {t('closingReport.printButton')}
          </button>
        </div>
      </div>
      <div className="mb-3 text-[11.5px] text-muted-foreground">{t('closingReport.description')}</div>

      <div className="mb-3 flex flex-wrap items-end gap-4">
        <label className="text-[12px]">
          <div className="mb-1 text-muted-foreground">{t('closingReport.carryForwardLabel')}</div>
          <input
            type="number"
            step="0.01"
            value={carryDraft}
            onChange={(e) => {
              setCarryDraft(e.target.value);
              setCarrySaved(false);
            }}
            className="h-9 w-32 rounded-lg border border-border px-2 text-right text-[13px]"
          />
        </label>
        {report && report.carryForwardSource !== 'auto' && (
          <div className="flex items-center gap-2 pb-0.5">
            <button
              onClick={saveCarry}
              disabled={carrySaving}
              className="h-9 rounded-lg border border-border bg-card px-3 text-[12px] font-semibold disabled:opacity-50"
            >
              {carrySaving ? t('common.saving') : t('closingReport.saveCarryButton')}
            </button>
            <div className="text-[11px] text-muted-foreground">
              {carryError ? (
                <span className="text-destructive">{carryError}</span>
              ) : carrySaved ? (
                t('closingReport.carrySavedHint')
              ) : (
                t('closingReport.carryForwardManualHint')
              )}
            </div>
          </div>
        )}
        <label className="min-w-[260px] flex-1 text-[12px]">
          <div className="mb-1 text-muted-foreground">{t('closingReport.noteLabel')}</div>
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t('closingReport.notePlaceholder')}
            className="h-9 w-full rounded-lg border border-border px-2 text-[12.5px]"
          />
        </label>
      </div>

      {!report ? (
        <div className="text-[12.5px] text-muted-foreground">{t('common.loadingEllipsis')}</div>
      ) : (
        <div className="max-h-[420px] overflow-auto rounded-lg border border-border">
          <table className="w-full text-[11.5px]">
            <thead className="sticky top-0 bg-secondary/80">
              <tr>
                {headers.map((h) => (
                  <th key={h} className="px-2 py-1.5 text-center font-semibold leading-tight">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.date} className={'border-t border-border' + (r.total === 0 && !r.final ? ' text-muted-foreground' : '')}>
                  {rowCells(r).map((c, i) => (
                    <td key={i} className={'whitespace-nowrap px-2 py-1 ' + (i < 2 ? 'text-left' : 'text-right')}>
                      {c}
                    </td>
                  ))}
                </tr>
              ))}
              <tr className="border-t-2 border-border bg-secondary/40 font-bold">
                {totalCells().map((c, i) => (
                  <td key={i} className={'whitespace-nowrap px-2 py-1.5 ' + (i < 2 ? 'text-left' : 'text-right')}>
                    {c}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      )}
      {autoNotes.length > 0 && (
        <div className="mt-2 flex flex-col gap-0.5 text-[11.5px] text-muted-foreground">
          {autoNotes.map((n) => (
            <div key={n}>{n}</div>
          ))}
        </div>
      )}
    </div>
  );
}
