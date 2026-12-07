import { NextResponse } from 'next/server';
import { randomBytes, randomInt } from 'crypto';
import { z } from 'zod';
import { createPosAdminClient, getPosStoreId } from '@/lib/supabase/admin';
import { withPosStaff } from '@/lib/pos-auth';
import {
  SECRET_BOT_TOKEN,
  SECRET_WEBHOOK,
  getSecret,
  saveReservationConfig,
  setSecret,
  tg,
} from '@/lib/reservation-bot/server';

// Telegram予約ボットの接続・切断・スタッフグループ登録コードの発行 (2026-12-07 追加)。manager 以上。
//
// 接続 (POST {token}): getMe でトークンを確認 → トークンと webhook 用の秘密値を pos.store_secrets に
// 保存 → このデプロイの /api/telegram/reservation-bot を webhook に登録 → コマンド一覧を設定 →
// スタッフグループ登録用のコードを発行。トークンは画面にも設定APIにも二度と返さない。

const connectSchema = z.object({ token: z.string().trim().regex(/^\d{5,}:[A-Za-z0-9_-]{30,}$/, 'トークンの形式が正しくありません') });

export const POST = withPosStaff('manager', async (_session, req) => {
  const json = await req.json().catch(() => null);
  const parsed = connectSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'invalid_request' }, { status: 400 });
  }
  const token = parsed.data.token;
  const me = await tg<{ username?: string }>(token, 'getMe', {});
  if (!me.ok || !me.result?.username) {
    return NextResponse.json({ error: 'このトークンではボットに接続できませんでした。BotFatherで発行したトークンを確認してください。' }, { status: 400 });
  }

  const supabase = createPosAdminClient();
  const storeId = getPosStoreId();
  const webhookSecret = randomBytes(24).toString('hex');
  const origin = new URL(req.url).origin;

  const hook = await tg(token, 'setWebhook', {
    url: `${origin}/api/telegram/reservation-bot`,
    secret_token: webhookSecret,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  });
  if (!hook.ok) {
    return NextResponse.json({ error: `Telegramへの登録に失敗しました: ${hook.description ?? ''}` }, { status: 502 });
  }

  await setSecret(supabase, storeId, SECRET_BOT_TOKEN, token);
  await setSecret(supabase, storeId, SECRET_WEBHOOK, webhookSecret);
  await tg(token, 'setMyCommands', {
    commands: [
      { command: 'start', description: 'Menu' },
      { command: 'new', description: 'Make a reservation' },
      { command: 'my', description: 'My reservations' },
      { command: 'lang', description: 'Language' },
    ],
  });

  const config = await saveReservationConfig(supabase, storeId, (c) => ({
    ...c,
    bot: {
      ...c.bot,
      username: me.result!.username!,
      linkCode: c.bot.staffChatId ? c.bot.linkCode : String(randomInt(100000, 999999)),
      expenseLinkCode: c.bot.expenseChatId ? c.bot.expenseLinkCode : String(randomInt(100000, 999999)),
    },
  }));
  return NextResponse.json({ config, botConnected: true });
});

// 切断: webhook を外し、トークンを消す (スタッフグループの登録も外す)。
export const DELETE = withPosStaff('manager', async () => {
  const supabase = createPosAdminClient();
  const storeId = getPosStoreId();
  const token = await getSecret(supabase, storeId, SECRET_BOT_TOKEN);
  if (token) await tg(token, 'deleteWebhook', {});
  await setSecret(supabase, storeId, SECRET_BOT_TOKEN, null);
  await setSecret(supabase, storeId, SECRET_WEBHOOK, null);
  const config = await saveReservationConfig(supabase, storeId, (c) => ({
    ...c,
    bot: {
      ...c.bot,
      username: null,
      staffChatId: null,
      staffChatTitle: null,
      linkCode: null,
      expenseChatId: null,
      expenseChatTitle: null,
      expenseLinkCode: null,
    },
  }));
  return NextResponse.json({ config, botConnected: false });
});

// PATCH: スタッフグループ / 経費グループの登録コードの発行、ボットの表示名・説明文の変更。
//   { action: 'staffCode' } | { action: 'expenseCode' } | { action: 'profile', name, description }
const patchSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('staffCode') }),
  z.object({ action: z.literal('expenseCode') }),
  z.object({
    action: z.literal('profile'),
    name: z.string().trim().min(1, '表示名を入力してください').max(64),
    description: z.string().trim().max(500),
  }),
]);

export const PATCH = withPosStaff('manager', async (_session, req) => {
  const json = await req.json().catch(() => ({ action: 'staffCode' }));
  const parsed = patchSchema.safeParse(json ?? { action: 'staffCode' });
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'invalid_request' }, { status: 400 });
  }
  const supabase = createPosAdminClient();
  const storeId = getPosStoreId();

  if (parsed.data.action === 'profile') {
    const token = await getSecret(supabase, storeId, SECRET_BOT_TOKEN);
    if (!token) return NextResponse.json({ error: 'ボットが接続されていません' }, { status: 409 });
    const { name, description } = parsed.data;
    // 表示名は Telegram 側の制限で短時間に何度も変えられないことがある (429)。
    const r1 = await tg(token, 'setMyName', { name });
    if (!r1.ok) {
      return NextResponse.json({ error: `表示名を変更できませんでした: ${r1.description ?? ''}` }, { status: 502 });
    }
    await tg(token, 'setMyDescription', { description });
    await tg(token, 'setMyShortDescription', { short_description: description.slice(0, 120) });
    const config = await saveReservationConfig(supabase, storeId, (c) => c);
    return NextResponse.json({ config, botConnected: true });
  }

  const code = String(randomInt(100000, 999999));
  const config = await saveReservationConfig(supabase, storeId, (c) => ({
    ...c,
    bot: parsed.data.action === 'expenseCode' ? { ...c.bot, expenseLinkCode: code } : { ...c.bot, linkCode: code },
  }));
  return NextResponse.json({ config, botConnected: true });
});
