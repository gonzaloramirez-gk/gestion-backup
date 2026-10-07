import { mutate, queryOne } from "../query";

export type CaptchaSyncState = {
  art_date: string;
  session_cookie_0: string | null;
  session_cookie_1: string | null;
  updated_by: string | null;
  updated_at: string | null;
  last_tick_at: string | null;
  last_status: string | null;
  last_fetched: number;
  last_inserted: number;
};

export async function getCaptchaSyncState(artDate: string): Promise<CaptchaSyncState | null> {
  const row = await queryOne<CaptchaSyncState>("SELECT * FROM captcha_sync_state WHERE art_date = ?", [artDate]);
  return row ?? null;
}

/** Guarda los cookies del día (el primer guardado del día habilita el tick). */
export async function saveCaptchaSession(
  artDate: string,
  cookie0: string,
  cookie1: string,
  updatedBy: string | null,
): Promise<void> {
  const now = new Date().toISOString();
  await mutate(
    `INSERT INTO captcha_sync_state (art_date, session_cookie_0, session_cookie_1, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (art_date) DO UPDATE SET
       session_cookie_0 = excluded.session_cookie_0,
       session_cookie_1 = excluded.session_cookie_1,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    [artDate, cookie0, cookie1, updatedBy, now],
  );
}

/** Registra el resultado de un tick (fetch + upsert). */
export async function recordCaptchaTick(
  artDate: string,
  status: string,
  fetched: number,
  inserted: number,
): Promise<void> {
  const now = new Date().toISOString();
  await mutate(
    `INSERT INTO captcha_sync_state (art_date, last_tick_at, last_status, last_fetched, last_inserted)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (art_date) DO UPDATE SET
       last_tick_at = excluded.last_tick_at,
       last_status = excluded.last_status,
       last_fetched = excluded.last_fetched,
       last_inserted = excluded.last_inserted`,
    [artDate, now, status, fetched, inserted],
  );
}
