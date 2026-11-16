import { AppleCard } from "@/components/feature/card";
import {
  getCaptchaBotConfig,
  listCaptchaBotMessages,
  listCaptchaBotTemplates,
} from "@/lib/db/repos/captcha-slack-bot-switch";

import { CaptchaBotForm } from "./captcha-bot-form";

function formatStamp(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("es-AR", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "America/Argentina/Buenos_Aires",
  }).format(date);
}

/**
 * Tab "Bot" de /captchas: configuración del canal, banco de plantillas e
 * historial de mensajes enviados. Sólo se renderiza para supervisor/PM (la
 * vista padre ya gatea el acceso).
 */
export async function CaptchaBotTab() {
  const [config, templates, messages] = await Promise.all([
    getCaptchaBotConfig(),
    listCaptchaBotTemplates(),
    listCaptchaBotMessages(50),
  ]);

  return (
    <div className="space-y-6">
      <CaptchaBotForm
        config={{
          channelId: config.channelId ?? "",
          enabled: config.enabled,
          rankingEnabled: config.rankingEnabled,
          pendingThreshold: config.pendingThreshold,
          weekdayTemporal: config.weekdayTemporal,
          weekdayCierre: config.weekdayCierre,
          saturdayCut: config.saturdayCut,
        }}
        rankingTemporalTemplates={templates
          .filter((tpl) => tpl.kind === "ranking_temporal")
          .map((tpl) => ({ id: tpl.id, body: tpl.body }))}
        rankingCierreTemplates={templates
          .filter((tpl) => tpl.kind === "ranking_cierre")
          .map((tpl) => ({ id: tpl.id, body: tpl.body }))}
        pendingTemplates={templates
          .filter((tpl) => tpl.kind === "pending")
          .map((tpl) => ({ id: tpl.id, body: tpl.body }))}
      />

      <AppleCard>
        <h2 className="text-[15px] font-semibold">Historial de mensajes</h2>
        <p className="text-xs text-muted-foreground">Últimos {messages.length} envíos (ranking y avisos).</p>
        {messages.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Todavía no se envió ningún mensaje.</p>
        ) : (
          <ul className="mt-2 divide-y divide-foreground/10">
            {messages.map((message) => (
              <li key={message.id} className="py-2.5">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="rounded-full bg-foreground/5 px-2 py-0.5 font-medium text-foreground">
                    {message.kind === "pending"
                      ? "Aviso"
                      : message.kind === "ranking_cierre"
                        ? "Ranking · cierre"
                        : "Ranking · temporal"}
                  </span>
                  <span className="tabular-nums">{formatStamp(message.createdAt)}</span>
                  <span
                    className={
                      message.status === "error"
                        ? "text-red-500"
                        : message.status === "ok"
                          ? "text-emerald-600"
                          : "text-muted-foreground"
                    }
                  >
                    {message.status}
                  </span>
                </div>
                {message.text ? <p className="mt-1 whitespace-pre-wrap text-sm">{message.text}</p> : null}
                {message.error ? <p className="mt-1 text-xs text-red-500">{message.error}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </AppleCard>
    </div>
  );
}
