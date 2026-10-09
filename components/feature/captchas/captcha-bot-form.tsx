"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { AppleCard } from "@/components/feature/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { CaptchaBotKind } from "@/lib/db/repos/captcha-slack-bot";

type TemplateItem = { id: string; body: string };

export type CaptchaBotFormConfig = {
  channelId: string;
  enabled: boolean;
  pendingThreshold: number;
  weekdayTemporal: string;
  weekdayCierre: string;
  saturdayCut: string;
};

/**
 * Config del bot de captchas + banco de plantillas. Solo supervisores/PM
 * (la page ya gatea el acceso). Guarda vía server actions y refresca.
 */
export function CaptchaBotForm({
  config,
  rankingTemplates,
  pendingTemplates,
}: {
  config: CaptchaBotFormConfig;
  rankingTemplates: TemplateItem[];
  pendingTemplates: TemplateItem[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [manualPending, startManual] = useTransition();
  const [preview, setPreview] = useState<string | null>(null);

  const [channelId, setChannelId] = useState(config.channelId);
  const [enabled, setEnabled] = useState(config.enabled);
  const [threshold, setThreshold] = useState(String(config.pendingThreshold));
  const [weekdayTemporal, setWeekdayTemporal] = useState(config.weekdayTemporal);
  const [weekdayCierre, setWeekdayCierre] = useState(config.weekdayCierre);
  const [saturdayCut, setSaturdayCut] = useState(config.saturdayCut);

  function saveConfig() {
    const parsedThreshold = Number(threshold);
    startTransition(async () => {
      const { saveCaptchaBotConfigAction } = await import("@/app/captchas/bot-actions");
      const result = await saveCaptchaBotConfigAction({
        channelId,
        enabled,
        pendingThreshold: Number.isFinite(parsedThreshold) ? parsedThreshold : 10,
        weekdayTemporal,
        weekdayCierre,
        saturdayCut,
      });
      if (result.ok) toast.success("Configuración guardada");
      else toast.error(result.error);
      router.refresh();
    });
  }

  function sendRankingNow() {
    startManual(async () => {
      const { sendCaptchaRankingNowAction } = await import("@/app/captchas/bot-actions");
      const result = await sendCaptchaRankingNowAction();
      if (result.ok) {
        setPreview(result.text);
        toast.success("Ranking enviado al canal");
      } else {
        toast.error(result.error);
      }
      router.refresh();
    });
  }

  return (
    <div className="space-y-6">
      <AppleCard>
        <h2 className="text-[15px] font-semibold">Configuración</h2>
        <p className="text-xs text-muted-foreground">
          El canal y los horarios corren en el worker (VPS). Los horarios son en hora Argentina (ART).
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="space-y-1.5 text-xs text-muted-foreground">
            ID del canal de Slack
            <Input
              value={channelId}
              onChange={(event) => setChannelId(event.target.value)}
              placeholder="C0123456789"
              className="h-9"
            />
          </label>
          <label className="space-y-1.5 text-xs text-muted-foreground">
            Umbral de pendientes (avisa si hay más de)
            <Input
              type="number"
              min={0}
              value={threshold}
              onChange={(event) => setThreshold(event.target.value)}
              className="h-9"
            />
          </label>
          <label className="space-y-1.5 text-xs text-muted-foreground">
            Corte temporal (lun-vie)
            <Input
              type="time"
              value={weekdayTemporal}
              onChange={(event) => setWeekdayTemporal(event.target.value)}
              className="h-9"
            />
          </label>
          <label className="space-y-1.5 text-xs text-muted-foreground">
            Corte de cierre (lun-vie)
            <Input
              type="time"
              value={weekdayCierre}
              onChange={(event) => setWeekdayCierre(event.target.value)}
              className="h-9"
            />
          </label>
          <label className="space-y-1.5 text-xs text-muted-foreground">
            Corte de sábado
            <Input
              type="time"
              value={saturdayCut}
              onChange={(event) => setSaturdayCut(event.target.value)}
              className="h-9"
            />
          </label>
          <label className="flex items-center gap-2 self-end text-sm">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
              className="size-4"
            />
            Bot activo
          </label>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={pending} onClick={saveConfig}>
            {pending ? "Guardando…" : "Guardar configuración"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={manualPending || pending}
            onClick={sendRankingNow}
          >
            {manualPending ? "Enviando…" : "Enviar ranking ahora"}
          </Button>
        </div>
        {preview ? (
          <div className="mt-3 rounded-xl bg-foreground/5 p-3">
            <p className="text-xs font-medium text-muted-foreground">Último ranking enviado a mano</p>
            <p className="mt-1 whitespace-pre-wrap text-sm">{preview}</p>
          </div>
        ) : null}
      </AppleCard>

      <TemplateBank kind="ranking" title="Plantillas de ranking" templates={rankingTemplates} />
      <TemplateBank kind="pending" title="Plantillas de aviso de pendientes" templates={pendingTemplates} />
    </div>
  );
}

const VARIABLES: Record<CaptchaBotKind, string> = {
  ranking: "{fecha}, {hora}, {ranking}, {total}, {participantes}",
  pending: "{fecha}, {hora}, {pendientes}, {umbral}",
};

function TemplateBank({
  kind,
  title,
  templates,
}: {
  kind: CaptchaBotKind;
  title: string;
  templates: TemplateItem[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(templates.map((template) => [template.id, template.body])),
  );
  const [newBody, setNewBody] = useState("");

  function save(id: string) {
    startTransition(async () => {
      const { saveCaptchaBotTemplateAction } = await import("@/app/captchas/bot-actions");
      const result = await saveCaptchaBotTemplateAction(kind, id, drafts[id] ?? "");
      if (result.ok) toast.success("Plantilla guardada");
      else toast.error(result.error);
      router.refresh();
    });
  }

  function remove(id: string) {
    startTransition(async () => {
      const { deleteCaptchaBotTemplateAction } = await import("@/app/captchas/bot-actions");
      const result = await deleteCaptchaBotTemplateAction(id);
      if (result.ok) toast.success("Plantilla borrada");
      else toast.error(result.error);
      router.refresh();
    });
  }

  function add() {
    startTransition(async () => {
      const { saveCaptchaBotTemplateAction } = await import("@/app/captchas/bot-actions");
      const result = await saveCaptchaBotTemplateAction(kind, null, newBody);
      if (result.ok) {
        toast.success("Plantilla agregada");
        setNewBody("");
      } else {
        toast.error(result.error);
      }
      router.refresh();
    });
  }

  return (
    <AppleCard>
      <h2 className="text-[15px] font-semibold">{title}</h2>
      <p className="text-xs text-muted-foreground">Variables disponibles: {VARIABLES[kind]}</p>
      <ul className="mt-3 space-y-3">
        {templates.length === 0 ? (
          <li className="text-sm text-muted-foreground">Todavía no hay plantillas de este tipo.</li>
        ) : (
          templates.map((template) => (
            <li key={template.id} className="space-y-2 rounded-xl bg-foreground/5 p-3">
              <textarea
                value={drafts[template.id] ?? ""}
                onChange={(event) => setDrafts((current) => ({ ...current, [template.id]: event.target.value }))}
                rows={3}
                className="w-full rounded-md border border-input bg-transparent p-2 text-sm"
              />
              <div className="flex gap-2">
                <Button type="button" size="sm" disabled={pending} onClick={() => save(template.id)}>
                  Guardar
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => remove(template.id)}
                >
                  Borrar
                </Button>
              </div>
            </li>
          ))
        )}
      </ul>
      <div className="mt-4 space-y-2 border-t border-foreground/10 pt-3">
        <textarea
          value={newBody}
          onChange={(event) => setNewBody(event.target.value)}
          rows={3}
          placeholder="Nueva plantilla…"
          className="w-full rounded-md border border-input bg-transparent p-2 text-sm"
        />
        <Button type="button" size="sm" disabled={pending || !newBody.trim()} onClick={add}>
          {pending ? "Agregando…" : "Agregar plantilla"}
        </Button>
      </div>
    </AppleCard>
  );
}
