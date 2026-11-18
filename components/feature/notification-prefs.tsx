"use client"

import { useEffect, useState, useTransition } from "react"
import { BellRingIcon, Loader2Icon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import {
  getNotificationPrefsAction,
  updateNotificationPrefsAction,
} from "@/lib/actions/notifications"
import { cn } from "@/lib/utils"

type PrefsMap = Record<string, Record<string, boolean>>

const TYPE_LABELS: Record<string, string> = {
  "late-login": "Login tardío",
  unmatched: "Login sin emparejar",
  "ip-change": "Cambio de IP",
  "location-change": "Cambio de ubicación",
  "vpn-proxy": "VPN o proxy detectado",
  gap: "Bache largo",
  "bache-accumulated": "Bache acumulado (40 min)",
  "productivity-hours": "Horas de productividad",
  "sync-error": "Error de sincronización",
  "meeting-new": "Nueva reunión",
  "meeting-now": "En reunión ahora",
  "vacation-requested": "Solicitud de vacaciones",
  "vacation-approved": "Vacaciones aprobadas",
  "vacation-rejected": "Vacaciones rechazadas",
}

type ScopeTab = { key: string; label: string }

/**
 * Preferencias de notificación del usuario, por tipo y por célula (PM).
 * Supervisor: un solo bloque (clave '*'). PM: tabs por célula + "General".
 */
export function NotificationPrefs({
  isPm,
  celulas,
}: {
  isPm: boolean
  celulas: string[]
}) {
  const [prefs, setPrefs] = useState<PrefsMap | null>(null)
  const [types, setTypes] = useState<string[]>([])
  const [active, setActive] = useState("")
  const [isPending, startTransition] = useTransition()
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    getNotificationPrefsAction().then((res) => {
      if (res.ok) {
        setPrefs(res.data.prefs)
        setTypes(res.data.types)
        // Tab activa por default: super → '*'; PM → su primera célula o '*'.
        setActive(isPm ? (celulas[0] ?? "*") : "*")
      }
    })
  }, [isPm, celulas])

  // Tabs: supervisor → solo 'General'; PM → 'General' + cada célula.
  const tabs: ScopeTab[] = [
    { key: "*", label: "General" },
    ...(isPm ? celulas.map((c) => ({ key: c, label: c })) : []),
  ]

  if (!prefs || !types.length) {
    return (
      <div className="flex justify-center py-8">
        <Loader2Icon className="size-5 motion-safe:animate-spin text-muted-foreground" aria-hidden />
      </div>
    )
  }

  const scopePrefs = prefs[active] ?? {}

  function toggle(type: string, enabled: boolean) {
    setPrefs((prev) => {
      if (!prev) return prev
      const scope = { ...(prev[active] ?? {}) }
      if (enabled) delete scope[type] // default ON: borrar el "off" explícito
      else scope[type] = false
      return { ...prev, [active]: scope }
    })
  }

  function save() {
    setSaving(true)
    startTransition(async () => {
      const result = await updateNotificationPrefsAction(active, scopePrefs)
      setSaving(false)
      if (result.ok) toast.success("Preferencias guardadas")
      else toast.error(result.error)
    })
  }

  return (
    <section aria-labelledby="profile-notif-prefs-heading" className="space-y-4 rounded-2xl bg-muted/40 p-4">
      <div className="flex items-center gap-2">
        <BellRingIcon className="size-4 text-muted-foreground" aria-hidden />
        <div>
          <h2 id="profile-notif-prefs-heading" className="text-sm font-semibold text-foreground">
            Notificaciones
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Elegí qué avisos querés recibir. Todo activado por defecto.
          </p>
        </div>
      </div>

      {tabs.length > 1 ? (
        <div className="flex flex-wrap items-center gap-1 rounded-full bg-background/60 p-1">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setActive(tab.key)}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-medium transition-colors",
                active === tab.key ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
      ) : null}

      <ul className="space-y-2">
        {types.map((type) => {
          const enabled = scopePrefs[type] !== false
          return (
            <li
              key={type}
              className="flex items-center justify-between gap-3 rounded-xl bg-background/60 px-3 py-2.5"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{TYPE_LABELS[type] ?? type}</p>
              </div>
              <Switch checked={enabled} onCheckedChange={(next) => toggle(type, next)} aria-label={TYPE_LABELS[type] ?? type} />
            </li>
          )
        })}
      </ul>

      <div className="flex justify-end">
        <Button type="button" size="sm" onClick={save} disabled={saving || isPending}>
          {saving ? <Loader2Icon className="size-4 motion-safe:animate-spin" aria-hidden /> : null}
          Guardar preferencias
        </Button>
      </div>
    </section>
  )
}
