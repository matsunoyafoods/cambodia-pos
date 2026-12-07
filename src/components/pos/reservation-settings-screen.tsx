'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  connectReservationBot,
  disconnectReservationBot,
  getReservationConfig,
  renewExpenseLinkCode,
  renewStaffLinkCode,
  ReservationApiError,
  saveReservationConfig,
  updateBotProfile,
} from '@/lib/reservation-client';
import {
  isLegacyTypeKey,
  type ReservationConfig,
  type ReservationSchedule,
  type ReservationTypeConfig,
} from '@/lib/reservation-config';
import { LANGS, LANG_LABEL, LOCALE_FOR_LANG, type Lang } from '@/lib/i18n/lang';
import { useStaff } from './staff-context';
import { LanguageProvider, useLanguage, STAFF_LANGUAGE_STORAGE_KEY } from './language-context';

// 予約の設定 (2026-12-07 追加)。予約の種類・ボットで予約できる時間・Telegram予約ボットの接続・
// スタッフグループの登録。owner / manager のみ編集できる。

export function ReservationSettingsScreen() {
  return (
    <LanguageProvider storageKey={STAFF_LANGUAGE_STORAGE_KEY} defaultLang="ja">
      <Inner />
    </LanguageProvider>
  );
}

const TR_LANGS = ['en', 'km', 'zh', 'ko'] as const;

function Inner() {
  const { t, lang } = useLanguage();
  const router = useRouter();
  const me = useStaff();
  const canManage = me.role === 'owner' || me.role === 'manager';

  const [config, setConfig] = useState<ReservationConfig | null>(null);
  const [botConnected, setBotConnected] = useState(false);
  const [types, setTypes] = useState<ReservationTypeConfig[]>([]);
  const [schedule, setSchedule] = useState<ReservationSchedule | null>(null);
  const [staffLang, setStaffLang] = useState<Lang>('ja');
  const [openTr, setOpenTr] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState('');
  const [botBusy, setBotBusy] = useState(false);
  const [botError, setBotError] = useState<string | null>(null);
  const [profileName, setProfileName] = useState('');
  const [profileDesc, setProfileDesc] = useState('');
  const [profileSaved, setProfileSaved] = useState(false);

  function apply(c: ReservationConfig, connected: boolean) {
    setConfig(c);
    setBotConnected(connected);
    setTypes(c.types);
    setSchedule(c.schedule);
    setStaffLang(c.bot.staffLang);
  }

  useEffect(() => {
    getReservationConfig()
      .then(({ config: c, botConnected: b }) => apply(c, b))
      .catch((err) => setError(err instanceof ReservationApiError ? err.message : t('rsv.loadError')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const weekdayNames = Array.from({ length: 7 }, (_, i) =>
    new Intl.DateTimeFormat(LOCALE_FOR_LANG[lang], { weekday: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, 0, 4 + i))),
  );

  function updateType(i: number, patch: Partial<ReservationTypeConfig>) {
    setTypes((prev) => prev.map((x, k) => (k === i ? { ...x, ...patch } : x)));
    setSaved(false);
  }

  function addType() {
    setTypes((prev) => [...prev, { key: `t_${Date.now().toString(36)}`, name: '', translations: {}, online: true }]);
    setSaved(false);
  }

  function removeType(i: number) {
    setTypes((prev) => prev.filter((_, k) => k !== i));
    setSaved(false);
  }

  function updateSchedule(patch: Partial<ReservationSchedule>) {
    setSchedule((prev) => (prev ? { ...prev, ...patch } : prev));
    setSaved(false);
  }

  async function save() {
    if (!schedule) return;
    const missingName = types.some((x) => !isLegacyTypeKey(x.key) && !x.name.trim());
    if (missingName) {
      setError(t('rsv.nameRequired'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const { config: c } = await saveReservationConfig({ types, schedule, staffLang });
      apply(c, botConnected);
      setSaved(true);
    } catch (err) {
      setError(err instanceof ReservationApiError ? err.message : t('rsv.saveError'));
    } finally {
      setSaving(false);
    }
  }

  async function connect() {
    setBotBusy(true);
    setBotError(null);
    try {
      const res = await connectReservationBot(token.trim());
      apply(res.config, res.botConnected);
      setToken('');
    } catch (err) {
      setBotError(err instanceof ReservationApiError ? err.message : t('rsv.botError'));
    } finally {
      setBotBusy(false);
    }
  }

  async function disconnect() {
    if (!window.confirm(t('rsv.disconnectConfirm'))) return;
    setBotBusy(true);
    setBotError(null);
    try {
      const res = await disconnectReservationBot();
      apply(res.config, res.botConnected);
    } catch (err) {
      setBotError(err instanceof ReservationApiError ? err.message : t('rsv.botError'));
    } finally {
      setBotBusy(false);
    }
  }

  async function saveProfile() {
    setBotBusy(true);
    setBotError(null);
    setProfileSaved(false);
    try {
      const res = await updateBotProfile(profileName.trim(), profileDesc.trim());
      apply(res.config, res.botConnected);
      setProfileSaved(true);
    } catch (err) {
      setBotError(err instanceof ReservationApiError ? err.message : t('rsv.botError'));
    } finally {
      setBotBusy(false);
    }
  }

  async function renewExpenseCode() {
    setBotBusy(true);
    setBotError(null);
    try {
      const res = await renewExpenseLinkCode();
      apply(res.config, res.botConnected);
    } catch (err) {
      setBotError(err instanceof ReservationApiError ? err.message : t('rsv.botError'));
    } finally {
      setBotBusy(false);
    }
  }

  async function renewCode() {
    setBotBusy(true);
    setBotError(null);
    try {
      const res = await renewStaffLinkCode();
      apply(res.config, res.botConnected);
    } catch (err) {
      setBotError(err instanceof ReservationApiError ? err.message : t('rsv.botError'));
    } finally {
      setBotBusy(false);
    }
  }

  const input = 'h-10 rounded-lg border border-border bg-background px-3 text-[13px] disabled:opacity-60';
  const card = 'flex flex-col gap-3 rounded-xl border border-border bg-card p-5';

  return (
    <div className="flex h-[800px] w-[1280px] flex-col overflow-hidden bg-background">
      <div className="flex h-16 flex-shrink-0 items-center justify-between border-b border-border px-6">
        <div className="flex items-center gap-3">
          <button
            onClick={() => router.push('/pos/reservations')}
            className="flex h-9 items-center gap-1 rounded-lg px-2.5 text-[12.5px] font-semibold text-muted-foreground hover:bg-secondary"
          >
            ← {t('rsv.back')}
          </button>
          <div>
            <div className="text-base font-bold">{t('rsv.title')}</div>
            <div className="text-xs text-muted-foreground">{t('rsv.subtitle')}</div>
          </div>
        </div>
        {canManage && (
          <button
            onClick={save}
            disabled={saving || !config}
            className={
              'h-10 rounded-lg px-5 text-[13px] font-bold disabled:opacity-60 ' +
              (saved ? 'bg-emerald-100 text-emerald-700' : 'bg-primary text-primary-foreground')
            }
          >
            {saving ? t('rsv.saving') : saved ? t('rsv.saved') : t('rsv.save')}
          </button>
        )}
      </div>

      <div className="flex-1 overflow-auto px-8 py-6">
        {!canManage && <div className="mb-4 text-[13px] text-muted-foreground">{t('common.managerOnly')}</div>}
        {error && <div className="mb-4 text-[13px] text-destructive">{error}</div>}
        {!config || !schedule ? (
          !error && <div className="text-[13px] text-muted-foreground">{t('common.loadingEllipsis')}</div>
        ) : (
          <div className="grid grid-cols-2 gap-5">
            <div className="flex flex-col gap-5">
              <section className={card}>
                <div className="text-[14px] font-bold">{t('rsv.typesTitle')}</div>
                <div className="text-[12px] leading-relaxed text-muted-foreground">{t('rsv.typesHelp')}</div>
                {types.map((x, i) => (
                  <div key={x.key} className="flex flex-col gap-2 rounded-lg border border-border p-3">
                    <div className="flex items-center gap-2">
                      <label className="sr-only" htmlFor={`type-name-${i}`}>{t('rsv.typeName')}</label>
                      <input
                        id={`type-name-${i}`}
                        value={x.name}
                        onChange={(e) => updateType(i, { name: e.target.value })}
                        placeholder={isLegacyTypeKey(x.key) ? t(`reservation.typeLabel.${x.key}`) : t('rsv.typeName')}
                        disabled={!canManage}
                        className={input + ' flex-1'}
                      />
                      <label className="flex items-center gap-1.5 text-[12px] whitespace-nowrap">
                        <input type="checkbox" checked={x.online} onChange={(e) => updateType(i, { online: e.target.checked })} disabled={!canManage} />
                        {t('rsv.typeOnline')}
                      </label>
                      <button
                        onClick={() => setOpenTr(openTr === i ? null : i)}
                        className="h-10 rounded-lg border border-border px-3 text-[12px] font-semibold"
                      >
                        {t('rsv.translations')}
                      </button>
                      {canManage && types.length > 1 && (
                        <button
                          onClick={() => removeType(i)}
                          className="h-10 rounded-lg border border-destructive/60 px-3 text-[12px] font-semibold text-destructive"
                        >
                          {t('rsv.removeType')}
                        </button>
                      )}
                    </div>
                    {isLegacyTypeKey(x.key) && !x.name && <div className="text-[11px] text-muted-foreground">{t('rsv.legacyNameHint')}</div>}
                    {openTr === i && (
                      <div className="grid grid-cols-2 gap-2">
                        {TR_LANGS.map((l) => (
                          <label key={l} className="flex flex-col gap-1 text-[11.5px] text-muted-foreground">
                            {LANG_LABEL[l]}
                            <input
                              value={x.translations?.[l] ?? ''}
                              onChange={(e) => updateType(i, { translations: { ...(x.translations ?? {}), [l]: e.target.value } })}
                              disabled={!canManage}
                              className={input}
                            />
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
                {canManage && (
                  <button onClick={addType} className="h-10 w-fit rounded-lg border border-dashed border-brand px-4 text-[12.5px] font-semibold text-brand">
                    {t('rsv.addType')}
                  </button>
                )}
              </section>

              <section className={card}>
                <div className="text-[14px] font-bold">{t('rsv.scheduleTitle')}</div>
                <div className="text-[12px] leading-relaxed text-muted-foreground">{t('rsv.scheduleHelp')}</div>
                <div className="grid grid-cols-3 gap-3">
                  <label className="flex flex-col gap-1 text-[12px] text-muted-foreground">
                    {t('rsv.slotStart')}
                    <input type="time" value={schedule.slotStart} onChange={(e) => updateSchedule({ slotStart: e.target.value })} disabled={!canManage} className={input} />
                  </label>
                  <label className="flex flex-col gap-1 text-[12px] text-muted-foreground">
                    {t('rsv.slotEnd')}
                    <input type="time" value={schedule.slotEnd} onChange={(e) => updateSchedule({ slotEnd: e.target.value })} disabled={!canManage} className={input} />
                  </label>
                  <label className="flex flex-col gap-1 text-[12px] text-muted-foreground">
                    {t('rsv.interval')}
                    <select value={schedule.intervalMin} onChange={(e) => updateSchedule({ intervalMin: Number(e.target.value) })} disabled={!canManage} className={input}>
                      {[15, 30, 60].map((m) => (
                        <option key={m} value={m}>
                          {t('rsv.minutes', { n: m })}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-[12px] text-muted-foreground">
                    {t('rsv.daysAhead')}
                    <input type="number" min={1} max={180} value={schedule.daysAhead} onChange={(e) => updateSchedule({ daysAhead: Number(e.target.value) || 1 })} disabled={!canManage} className={input} />
                  </label>
                  <label className="flex flex-col gap-1 text-[12px] text-muted-foreground">
                    {t('rsv.leadHours')}
                    <input type="number" min={0} max={168} value={schedule.minLeadHours} onChange={(e) => updateSchedule({ minLeadHours: Math.max(0, Number(e.target.value) || 0) })} disabled={!canManage} className={input} />
                  </label>
                  <label className="flex flex-col gap-1 text-[12px] text-muted-foreground">
                    {t('rsv.maxParty')}
                    <input type="number" min={1} max={50} value={schedule.maxPartySize} onChange={(e) => updateSchedule({ maxPartySize: Number(e.target.value) || 1 })} disabled={!canManage} className={input} />
                  </label>
                </div>
                <div className="flex flex-col gap-1.5">
                  <div className="text-[12px] text-muted-foreground">{t('rsv.closedDays')}</div>
                  <div className="flex flex-wrap gap-2">
                    {weekdayNames.map((name, d) => {
                      const closed = schedule.closedWeekdays.includes(d);
                      return (
                        <button
                          key={d}
                          onClick={() =>
                            updateSchedule({
                              closedWeekdays: closed ? schedule.closedWeekdays.filter((x) => x !== d) : [...schedule.closedWeekdays, d],
                            })
                          }
                          disabled={!canManage}
                          aria-pressed={closed}
                          className={
                            'h-10 min-w-[52px] rounded-lg border px-3 text-[12.5px] font-semibold ' +
                            (closed ? 'border-destructive bg-destructive/10 text-destructive' : 'border-border bg-card')
                          }
                        >
                          {name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>
            </div>

            <div className="flex flex-col gap-5">
              <section className={card}>
                <div className="text-[14px] font-bold">{t('rsv.botTitle')}</div>
                {botError && <div className="text-[12.5px] text-destructive">{botError}</div>}
                {botConnected && config.bot.username ? (
                  <>
                    <div className="text-[13px]">
                      {t('rsv.connectedAs')}{' '}
                      <a href={`https://t.me/${config.bot.username}`} target="_blank" rel="noreferrer" className="font-bold">
                        @{config.bot.username}
                      </a>
                    </div>
                    <div className="text-[12px] leading-relaxed text-muted-foreground">{t('rsv.shareHelp', { link: `https://t.me/${config.bot.username}` })}</div>
                    {canManage && (
                      <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
                        <div className="text-[12.5px] font-semibold">{t('rsv.profileTitle')}</div>
                        <label className="flex flex-col gap-1 text-[12px] text-muted-foreground">
                          {t('rsv.profileName')}
                          <input value={profileName} onChange={(e) => { setProfileName(e.target.value); setProfileSaved(false); }} maxLength={64} className={input} />
                        </label>
                        <label className="flex flex-col gap-1 text-[12px] text-muted-foreground">
                          {t('rsv.profileDesc')}
                          <textarea
                            value={profileDesc}
                            onChange={(e) => { setProfileDesc(e.target.value); setProfileSaved(false); }}
                            placeholder={t('rsv.profileDescPlaceholder')}
                            maxLength={500}
                            rows={2}
                            className="rounded-lg border border-border bg-background px-3 py-2 text-[13px]"
                          />
                        </label>
                        <button
                          onClick={saveProfile}
                          disabled={botBusy || !profileName.trim()}
                          className="h-10 w-fit rounded-lg border border-border px-4 text-[12.5px] font-semibold disabled:opacity-60"
                        >
                          {profileSaved ? t('rsv.profileSaved') : t('rsv.profileSave')}
                        </button>
                      </div>
                    )}
                    {canManage && (
                      <button onClick={disconnect} disabled={botBusy} className="h-10 w-fit rounded-lg border border-destructive/60 px-4 text-[12.5px] font-semibold text-destructive disabled:opacity-60">
                        {t('rsv.disconnect')}
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <div className="whitespace-pre-line text-[12px] leading-relaxed text-muted-foreground">{t('rsv.botHelp')}</div>
                    <label className="flex flex-col gap-1 text-[12px] text-muted-foreground">
                      {t('rsv.tokenLabel')}
                      <input
                        value={token}
                        onChange={(e) => setToken(e.target.value)}
                        placeholder="123456789:AA..."
                        autoComplete="off"
                        disabled={!canManage}
                        className={input + ' font-mono'}
                      />
                    </label>
                    {canManage && (
                      <button onClick={connect} disabled={botBusy || !token.trim()} className="h-10 w-fit rounded-lg bg-primary px-5 text-[12.5px] font-bold text-primary-foreground disabled:opacity-60">
                        {botBusy ? t('rsv.connecting') : t('rsv.connect')}
                      </button>
                    )}
                  </>
                )}
              </section>

              {botConnected && (
                <section className={card}>
                  <div className="text-[14px] font-bold">{t('rsv.staffGroupTitle')}</div>
                  {config.bot.staffChatId ? (
                    <div className="text-[13px]">{t('rsv.staffGroupLinked', { title: config.bot.staffChatTitle ?? String(config.bot.staffChatId) })}</div>
                  ) : (
                    <div className="text-[12px] leading-relaxed text-muted-foreground">{t('rsv.staffGroupNone')}</div>
                  )}
                  {config.bot.linkCode && (
                    <div className="flex flex-col gap-1.5 rounded-lg bg-secondary/50 p-3">
                      <div className="whitespace-pre-line text-[12px] leading-relaxed">{t('rsv.staffGroupHelp', { username: config.bot.username ?? '' })}</div>
                      <div className="font-mono text-[18px] font-bold">/link {config.bot.linkCode}</div>
                    </div>
                  )}
                  {canManage && (
                    <button onClick={renewCode} disabled={botBusy} className="h-10 w-fit rounded-lg border border-border px-4 text-[12.5px] font-semibold disabled:opacity-60">
                      {config.bot.staffChatId ? t('rsv.changeGroup') : t('rsv.newCode')}
                    </button>
                  )}
                  <label className="flex flex-col gap-1 text-[12px] text-muted-foreground">
                    {t('rsv.staffLang')}
                    <select value={staffLang} onChange={(e) => { setStaffLang(e.target.value as Lang); setSaved(false); }} disabled={!canManage} className={input + ' w-48'}>
                      {LANGS.map((l) => (
                        <option key={l} value={l}>
                          {LANG_LABEL[l]}
                        </option>
                      ))}
                    </select>
                  </label>
                </section>
              )}

              {botConnected && (
                <section className={card}>
                  <div className="text-[14px] font-bold">{t('rsv.expenseTitle')}</div>
                  {config.bot.expenseChatId ? (
                    <div className="text-[13px]">{t('rsv.expenseLinked', { title: config.bot.expenseChatTitle ?? String(config.bot.expenseChatId) })}</div>
                  ) : (
                    <div className="text-[12px] leading-relaxed text-muted-foreground">{t('rsv.expenseNone')}</div>
                  )}
                  {config.bot.expenseLinkCode && (
                    <div className="flex flex-col gap-1.5 rounded-lg bg-secondary/50 p-3">
                      <div className="whitespace-pre-line text-[12px] leading-relaxed">{t('rsv.expenseHelp', { username: config.bot.username ?? '' })}</div>
                      <div className="font-mono text-[18px] font-bold">/link_expense {config.bot.expenseLinkCode}</div>
                    </div>
                  )}
                  <div className="text-[11.5px] leading-relaxed text-muted-foreground">{t('rsv.expenseAdminNote')}</div>
                  {canManage && (
                    <button onClick={renewExpenseCode} disabled={botBusy} className="h-10 w-fit rounded-lg border border-border px-4 text-[12.5px] font-semibold disabled:opacity-60">
                      {config.bot.expenseChatId ? t('rsv.changeExpenseGroup') : t('rsv.newExpenseCode')}
                    </button>
                  )}
                </section>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
