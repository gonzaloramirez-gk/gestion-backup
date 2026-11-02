import { getCaptchaSyncState, recordCaptchaTick } from "@/lib/db/repos/captcha-sync-switch";
import { upsertCaptchaTasks } from "@/lib/db/repos/captcha-tasks-switch";
import type { CaptchaTaskRaw } from "@/lib/domain/captcha";
import { toArgDate } from "@/lib/domain/date";

const CAPTCHA_URL = "https://tasks.joinvillecontrol.com/api/turker/completed";
const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";

export type CaptchaTickResult =
  | { ticked: true; artDate: string; fetched: number; inserted: number }
  | {
      ticked: false;
      artDate: string;
      reason: "no_token" | "expired" | "rate_limited" | "fetch_error";
      detail?: string;
    };

/**
 * Un tick del worker: lee los cookies del día, trae el JSON y hace upsert
 * solo de lo nuevo (dedupe por id en el repo). Sin token del día no tickea.
 */
export async function runCaptchaTick(now = new Date(), artDate?: string): Promise<CaptchaTickResult> {
  const day = artDate ?? toArgDate(now.toISOString());
  const state = await getCaptchaSyncState(day);
  const cookie0 = state?.session_cookie_0?.trim() ?? "";
  const cookie1 = state?.session_cookie_1?.trim() ?? "";
  if (!cookie0 && !cookie1) {
    await recordCaptchaTick(day, "no_token", 0, 0);
    return { ticked: false, artDate: day, reason: "no_token" };
  }
  const cookieHeader = [
    cookie0 ? `AWSELBAuthSessionCookie-0=${cookie0}` : null,
    cookie1 ? `AWSELBAuthSessionCookie-1=${cookie1}` : null,
  ]
    .filter((part): part is string => part !== null)
    .join("; ");
  let response: Response;
  try {
    response = await fetch(CAPTCHA_URL, {
      // Sin timeout el worker quedaría colgado si el proveedor no responde.
      signal: AbortSignal.timeout(60_000),
      headers: {
        accept: "*/*",
        referer: "https://tasks.joinvillecontrol.com/",
        "user-agent": IPHONE_UA,
        cookie: cookieHeader,
      },
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "fetch failed";
    await recordCaptchaTick(day, "fetch_error", 0, 0);
    return { ticked: false, artDate: day, reason: "fetch_error", detail };
  }
  if (response.status === 401 || response.status === 403) {
    await recordCaptchaTick(day, "expired", 0, 0);
    return { ticked: false, artDate: day, reason: "expired", detail: `HTTP ${response.status}` };
  }
  if (response.status === 429) {
    await recordCaptchaTick(day, "rate_limited", 0, 0);
    return { ticked: false, artDate: day, reason: "rate_limited", detail: "HTTP 429" };
  }
  if (!response.ok) {
    await recordCaptchaTick(day, "fetch_error", 0, 0);
    return { ticked: false, artDate: day, reason: "fetch_error", detail: `HTTP ${response.status}` };
  }
  const parsed = (await response.json()) as { tasks?: CaptchaTaskRaw[] };
  const tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
  const { received, inserted } = await upsertCaptchaTasks(tasks, new Date().toISOString());
  await recordCaptchaTick(day, "ok", received, inserted);
  return { ticked: true, artDate: day, fetched: received, inserted };
}
