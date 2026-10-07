import { runCaptchaTick } from "@/lib/services/captcha-sync";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Tick del worker captcha (cron cada 10 min). Protegido con CRON_SECRET cuando está seteado. */
export async function GET(request: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = request.headers.get("authorization");
    if (auth !== `Bearer ${secret}`) return Response.json({ ok: false, error: "No autorizado" }, { status: 401 });
  }
  const result = await runCaptchaTick();
  return Response.json({ ok: true, result });
}
