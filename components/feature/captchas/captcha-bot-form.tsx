"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { toast } from "sonner";

import { AppleCard } from "@/components/feature/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { CaptchaBotKind } from "@/lib/db/repos/captcha-slack-bot";
import { renderTemplate, type CaptchaBotVars } from "@/lib/domain/captcha-slack-bot";

type TemplateItem = { id: string; body: string };

export type CaptchaBotFormConfig = {
  channelId: string;
  enabled: boolean;
  rankingEnabled: boolean;
  pendingThreshold: number;
  weekdayTemporal: string;
  weekdayCierre: string;
  saturdayCut: string;
};

/** Datos de ejemplo para la vista previa (no se envían; solo ilustran). */
const SAMPLE_VARS: Record<CaptchaBotKind, CaptchaBotVars> = {
  ranking_temporal: {
    fecha: "2026-10-09",
    hora: "11:15",
    ranking: "1. Ana — 42\n2. Beto — 30\n3. Caro — 25",
    total: 97,
    participantes: 3,
  },
  ranking_cierre: {
    fecha: "2026-10-09",
    hora: "17:00",
    ranking: "1. Ana — 88\n2. Beto — 71\n3. Caro — 60",
    total: 219,
    participantes: 3,
  },
  pending: { fecha: "2026-10-09", hora: "10:00", pendientes: 14, umbral: 10 },
};

const VARIABLES: Record<CaptchaBotKind, string[]> = {
  ranking_temporal: ["fecha", "hora", "ranking", "total", "participantes"],
  ranking_cierre: ["fecha", "hora", "ranking", "total", "participantes"],
  pending: ["fecha", "hora", "pendientes", "umbral"],
};

/** Inserta `text` en la posición del cursor y devuelve el nuevo valor. */
function insertAtCursor(el: HTMLTextAreaElement | null, text: string): string | null {
  if (!el) return null;
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? start;
  const next = el.value.slice(0, start) + text + el.value.slice(end);
  const caret = start + text.length;
  requestAnimationFrame(() => {
    el.focus();
    el.setSelectionRange(caret, caret);
  });
  return next;
}

/**
 * Config del bot de captchas + banco de plantillas (por corte). Solo
 * supervisores/PM (la page ya gatea el acceso).
 */
export function CaptchaBotForm({
  config,
  rankingTemporalTemplates,
  rankingCierreTemplates,
  pendingTemplates,
}: {
  config: CaptchaBotFormConfig;
  rankingTemporalTemplates: TemplateItem[];
  rankingCierreTemplates: TemplateItem[];
  pendingTemplates: TemplateItem[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [manualPending, startManual] = useTransition();
  const [preview, setPreview] = useState<string | null>(null);
  const [manualCut, setManualCut] = useState<"temporal" | "cierre">("cierre");

  const [channelId, setChannelId] = useState(config.channelId);
  const [enabled, setEnabled] = useState(config.enabled);
  // Se muestra al revés que la columna: el control dice "solo acumulado",
  // el campo guarda "ranking habilitado".
  const [soloAcumulado, setSoloAcumulado] = useState(!config.rankingEnabled);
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
        soloAcumulado,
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
      const result = await sendCaptchaRankingNowAction(manualCut);
      if (result.ok) {
        setPreview(result.text);
        toast.success(`Ranking ${manualCut === "temporal" ? "temporal" : "de cierre"} enviado al canal`);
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
          El canal y los horarios corren en el worker (VPS). Los horarios son en hora Argentina (ART). El aviso de
          pendientes no se envía de lunes a viernes entre las 13:00 y las 14:00.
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
          <div className="flex flex-col gap-2 self-end text-sm">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(event) => setEnabled(event.target.checked)}
                className="size-4"
              />
              Bot activo (todo)
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={soloAcumulado}
                onChange={(event) => setSoloAcumulado(event.target.checked)}
                className="size-4"
              />
              Solo aviso de acumulado (sin ranking)
            </label>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" disabled={pending} onClick={saveConfig}>
            {pending ? "Guardando…" : "Guardar configuración"}
          </Button>
          <span className="mx-1 h-5 w-px bg-foreground/10" />
          <select
            value={manualCut}
            onChange={(event) => setManualCut(event.target.value as "temporal" | "cierre")}
            aria-label="Tipo de corte a enviar"
            className="h-7 rounded-md border border-input bg-transparent px-2 text-sm"
          >
            <option value="cierre">Cierre</option>
            <option value="temporal">Temporal</option>
          </select>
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

      <TemplateBank
        kind="ranking_temporal"
        title="Plantillas · Corte temporal"
        hint="Se usa en el corte de la mañana (lun-vie)."
        templates={rankingTemporalTemplates}
      />
      <TemplateBank
        kind="ranking_cierre"
        title="Plantillas · Cierre del día"
        hint="Se usa en el cierre (lun-vie y el sábado)."
        templates={rankingCierreTemplates}
      />
      <TemplateBank
        kind="pending"
        title="Plantillas · Aviso de pendientes"
        hint="Se usa cuando la cola supera el umbral."
        templates={pendingTemplates}
      />
    </div>
  );
}

function TemplateBank({
  kind,
  title,
  hint,
  templates,
}: {
  kind: CaptchaBotKind;
  title: string;
  hint: string;
  templates: TemplateItem[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(templates.map((template) => [template.id, template.body])),
  );
  const [newBody, setNewBody] = useState("");
  const refs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const newRef = useRef<HTMLTextAreaElement | null>(null);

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

  function insertInto(targetId: string, name: string) {
    const token = `{${name}}`;
    if (targetId === "new") {
      const next = insertAtCursor(newRef.current, token);
      if (next !== null) setNewBody(next);
      return;
    }
    const next = insertAtCursor(refs.current[targetId] ?? null, token);
    if (next !== null) setDrafts((current) => ({ ...current, [targetId]: next }));
  }

  return (
    <AppleCard>
      <div>
        <h2 className="text-[15px] font-semibold">{title}</h2>
        <p className="text-xs text-muted-foreground">
          {hint} Se rota al azar evitando repetir la última. Clic en una variable para insertarla.
        </p>
      </div>
      <ul className="mt-1 space-y-4">
        {templates.length === 0 ? (
          <li className="text-sm text-muted-foreground">Todavía no hay variaciones de este tipo.</li>
        ) : (
          templates.map((template, index) => (
            <li key={template.id} className="rounded-xl border border-foreground/10 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-muted-foreground">Variación {index + 1}</span>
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
              </div>
              <textarea
                ref={(el) => {
                  refs.current[template.id] = el;
                }}
                value={drafts[template.id] ?? ""}
                onChange={(event) =>
                  setDrafts((current) => ({ ...current, [template.id]: event.target.value }))
                }
                rows={5}
                className="mt-2 w-full resize-y rounded-lg border border-input bg-transparent p-2.5 font-mono text-[13px] leading-relaxed outline-none focus:ring-2 focus:ring-ring/40"
              />
              <VariableChips kind={kind} onInsert={(name) => insertInto(template.id, name)} />
              <Preview kind={kind} body={drafts[template.id] ?? ""} />
            </li>
          ))
        )}
      </ul>
      <div className="mt-4 border-t border-foreground/10 pt-4">
        <p className="mb-2 text-xs font-semibold text-muted-foreground">Nueva variación</p>
        <textarea
          ref={newRef}
          value={newBody}
          onChange={(event) => setNewBody(event.target.value)}
          rows={5}
          placeholder="Escribí el mensaje…"
          className="w-full resize-y rounded-lg border border-input bg-transparent p-2.5 font-mono text-[13px] leading-relaxed outline-none focus:ring-2 focus:ring-ring/40"
        />
        <VariableChips kind={kind} onInsert={(name) => insertInto("new", name)} />
        {newBody.trim() ? <Preview kind={kind} body={newBody} /> : null}
        <div className="mt-2">
          <Button type="button" size="sm" disabled={pending || !newBody.trim()} onClick={add}>
            {pending ? "Agregando…" : "Agregar variación"}
          </Button>
        </div>
      </div>
    </AppleCard>
  );
}

function VariableChips({ kind, onInsert }: { kind: CaptchaBotKind; onInsert: (name: string) => void }) {
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {VARIABLES[kind].map((name) => (
        <button
          key={name}
          type="button"
          onClick={() => onInsert(name)}
          className="rounded-md bg-foreground/5 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
        >
          {`{${name}}`}
        </button>
      ))}
    </div>
  );
}

function Preview({ kind, body }: { kind: CaptchaBotKind; body: string }) {
  const rendered = renderTemplate(body, SAMPLE_VARS[kind]);
  return (
    <div className="mt-2 rounded-lg bg-foreground/5 p-2.5">
      <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Vista previa</p>
      <p className="mt-1 whitespace-pre-wrap text-sm">{rendered.trim() ? rendered : "—"}</p>
    </div>
  );
}
