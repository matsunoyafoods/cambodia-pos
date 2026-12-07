import type { ReservationConfig } from './reservation-config';

/**
 * 予約受付機能の API クライアント (設定画面などと同じ、同一オリジン・cookie 認証)。
 */

export class ReservationApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = 'ReservationApiError';
  }
}

/** 従来の4種類 (normal 等) と、店舗が設定画面で追加した種類のキー (2026-12-07 から自由なキー) */
export type ReservationType = string;
/** pending = Telegram予約の承認待ち、declined = お断り (2026-12-07 追加) */
export type ReservationStatus = 'pending' | 'confirmed' | 'declined' | 'cancelled';

export type ReservationRecord = {
  id: string;
  reservationType: ReservationType;
  customerName: string;
  phone: string | null;
  partySize: number | null;
  reservationDate: string; // 'YYYY-MM-DD'
  reservationTime: string | null; // 'HH:MM'
  details: Record<string, string>;
  notes: string | null;
  status: ReservationStatus;
  createdByName: string | null;
  createdAt: string;
  /** 'pos' = POSで直接受け付けた電話予約。'app' = matsunoya-dineアプリ予約 (読み取り専用でマージ表示、2026-08-31 追加) */
  source: 'pos' | 'app' | 'telegram';
  /** 承認・お断りしたスタッフ (Telegram予約のみ、2026-12-07 追加) */
  decidedByName?: string | null;
  /** 割り当てられた卓コード (2026-09-02 追加)。未割当は [] */
  tableCodes: string[];
};

export type CreateReservationInput = {
  reservationType: ReservationType;
  customerName: string;
  phone?: string;
  partySize?: number;
  reservationDate: string;
  reservationTime?: string;
  details?: Record<string, string>;
  notes?: string;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // ignore JSON parse failure
    }
    throw new ReservationApiError(message, res.status);
  }

  return res.json() as Promise<T>;
}

export function getReservations(): Promise<{ items: ReservationRecord[] }> {
  return request('/api/reservations');
}

export function createReservation(input: CreateReservationInput): Promise<ReservationRecord> {
  return request('/api/reservations', { method: 'POST', body: JSON.stringify(input) });
}

export function cancelReservation(id: string): Promise<ReservationRecord> {
  return request(`/api/reservations/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }) });
}

// 予約の卓割り当て (2026-09-02 追加)。POS電話予約・アプリ予約どちらの id でも呼べる。
export function assignReservationTables(id: string, tableCodes: string[]): Promise<{ id: string; tableCodes: string[] }> {
  return request(`/api/reservations/${encodeURIComponent(id)}/tables`, {
    method: 'PATCH',
    body: JSON.stringify({ tableCodes }),
  });
}

// ---- Telegram予約ボット・店舗ごとの予約設定 (2026-12-07 追加) ----

/** Telegram予約の承認 (confirmed) / お断り (declined)。お客様へはボットから自動で知らせる */
export function decideReservation(id: string, status: 'confirmed' | 'declined'): Promise<ReservationRecord> {
  return request(`/api/reservations/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
}

export type ReservationConfigResponse = { config: ReservationConfig; botConnected: boolean };

export function getReservationConfig(): Promise<ReservationConfigResponse> {
  return request('/api/reservation-config');
}

export function saveReservationConfig(input: {
  types: ReservationConfig['types'];
  schedule: ReservationConfig['schedule'];
  staffLang: ReservationConfig['bot']['staffLang'];
}): Promise<{ config: ReservationConfig }> {
  return request('/api/reservation-config', { method: 'PUT', body: JSON.stringify(input) });
}

export function connectReservationBot(token: string): Promise<ReservationConfigResponse> {
  return request('/api/reservation-bot', { method: 'POST', body: JSON.stringify({ token }) });
}

export function disconnectReservationBot(): Promise<ReservationConfigResponse> {
  return request('/api/reservation-bot', { method: 'DELETE' });
}

export function renewStaffLinkCode(): Promise<ReservationConfigResponse> {
  return request('/api/reservation-bot', { method: 'PATCH', body: JSON.stringify({ action: 'staffCode' }) });
}

/** 経費グループの登録コードを発行 (2026-12-07 追加) */
export function renewExpenseLinkCode(): Promise<ReservationConfigResponse> {
  return request('/api/reservation-bot', { method: 'PATCH', body: JSON.stringify({ action: 'expenseCode' }) });
}

/** ボットの表示名・説明文を変更 (Telegram の setMyName / setMyDescription) */
export function updateBotProfile(name: string, description: string): Promise<ReservationConfigResponse> {
  return request('/api/reservation-bot', { method: 'PATCH', body: JSON.stringify({ action: 'profile', name, description }) });
}
