/**
 * Notifications service — entrega y detección de señales (auto-notifications,
 * Fase 1 in-app).
 *
 * - `notify` es la ÚNICA API de entrega: los detectores llaman notify y cada
 *   canal (in-app hoy; web push en Fase 2) la implementa. Agregar un canal
 *   NO modifica detectores (contrato de canal, spec user-notifications).
 * - Idempotencia por `uniqueKey` sufijado por audiencia (`:user:{id}` /
 *   `:role:{role}`): un re-intento de la misma señal + audiencia no
 *   re-notifica (INSERT ON CONFLICT DO NOTHING).
 * - Gating `NOTIFICATIONS_ENABLED` (default true): en false, cero detección
 *   y cero escrituras.
 * - Los detectores son best-effort: nunca lanzan — un fallo de detección
 *   jamás rompe el login ni el sync (fire-and-forget en after()/catch).
 *
 * Los detectores de planilla (gaps, sync-error) viven en
 * `lib/services/task-sheets.ts` junto a `gapBetweenRows`/`effectiveGapSeconds`
 * (evita un import circular y comparten helpers privados de ese módulo).
 */
import { getPersonById } from "@/lib/db/repos/people-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { listSupervisorsByCelula } from "@/lib/db/repos/users-switch"
import {
  insertIdempotent,
  listAll as listAllRepo,
  listUnread as listUnreadRepo,
  markRead as markReadRepo,
  markAllRead as markAllReadRepo,
} from "@/lib/db/repos/notifications-switch"
import { listRecentByPerson, hasEarlierLoginToday } from "@/lib/db/repos/login-logs-switch"
import { sendSlackDm } from "@/lib/services/slack-notifications"
import { getNotificationPrefs, isTypeEnabled } from "@/lib/db/repos/notification-prefs-switch"
import { toArgTime, utcMinutesOfDay } from "@/lib/domain/date"
import { LOCATION_HISTORY_WINDOW, isLocationChange, previousLocations } from "@/lib/domain/location"
import { shouldAlertRisk, type IpIntel } from "@/lib/domain/ip-intel"
import type {
  Notification,
  NotificationSeverity,
  NotificationType,
  UserRole,
} from "@/lib/domain"

export type { Notification, NotificationSeverity, NotificationType, UserRole }

/** Feature flag — default true; en false cero detección y cero escrituras. */
export function notificationsEnabled(): boolean {
  return process.env.NOTIFICATIONS_ENABLED !== "false"
}

/** Destinatario: un usuario concreto o TODO un rol (una fila por audiencia). */
export type NotificationTarget = { userId: string } | { role: UserRole }

export type NotificationInput = {
  type: NotificationType
  severity: NotificationSeverity
  /** Payload por tipo de señal (display name, hora, IP, gaps…). */
  metadata: Record<string, unknown>
  uniqueKey: string
  targets: NotificationTarget[]
}

/**
 * Contrato de canal — habilita Fase 2 (web push): un `pushChannel`
 * implementa `deliver` y se agrega al array de `notify`; los detectores
 * quedan intactos. Devuelve las filas NUEVAS que materializó (0 si la señal
 * ya existía: el INSERT es idempotente).
 */
export type NotificationChannel = {
  deliver(input: NotificationInput): Promise<number>
}

/** Canal in-app: persiste UNA fila en `notifications` (INSERT idempotente). */
export const inAppChannel: NotificationChannel = {
  async deliver(input) {
    const target = input.targets[0]
    if (!target) return 0
    return insertIdempotent({
      recipientUserId: "userId" in target ? target.userId : null,
      recipientRole: "role" in target ? target.role : null,
      type: input.type,
      severity: input.severity,
      metadata: input.metadata,
      uniqueKey: input.uniqueKey,
    })
  },
}

/**
 * Punto de entrada único de entrega. Materializa UNA fila por target con el
 * uniqueKey sufijado por audiencia y lo pasa por cada canal (default:
 * in-app). Flag apagado → no-op (cero escrituras). Devuelve las filas NUEVAS
 * totales (0 en re-corridas idempotentes).
 */
export async function notify(
  input: NotificationInput,
  channels: NotificationChannel[] = [inAppChannel],
): Promise<number> {
  if (!notificationsEnabled()) return 0

  // Célula declarada en la señal (para el scoping por célula del destinatario
  // por rol). null para org-wide (unmatched, re-link).
  const celula = typeof input.metadata?.celula === "string" ? input.metadata.celula : null

  let created = 0
  for (const target of input.targets) {
    // Aplicar prefs de userId targets: si el usuario desactivó este tipo en
    // esta célula, no se materializa su fila individual. Los targets por ROL
    // no se filtran acá (no tienen un userId): las prefs de rol se aplican en
    // la lectura (listUnread/listAllNotifications) para no duplicar filas.
    if ("userId" in target) {
      const prefs = await getNotificationPrefs(target.userId)
      if (!isTypeEnabled(prefs, celula, input.type)) continue
    }

    const suffix = "userId" in target ? `:user:${target.userId}` : `:role:${target.role}`
    const perAudience: NotificationInput = {
      ...input,
      uniqueKey: `${input.uniqueKey}${suffix}`,
      targets: [target],
    }
    for (const channel of channels) {
      created += await channel.deliver(perAudience)
    }
  }
  return created
}

// ---------------------------------------------------------------------------
// Capa de servicio (wrappers sobre el repo) — superficie de lectura/marcado
// ---------------------------------------------------------------------------

export async function listUnread(userId: string, role: UserRole): Promise<Notification[]> {
  const notifications = await listUnreadRepo(userId, role)
  const prefs = await getNotificationPrefs(userId)
  // Filtrar por preferencias: las notif por rol y por userId se ocultan si el
  // usuario desactivó ese tipo en la célula declarada (o '*', para org-wide).
  return notifications.filter((n) => {
    const declared = typeof n.metadata.celula === "string" ? n.metadata.celula : null
    return isTypeEnabled(prefs, declared, n.type)
  })
}

/** Marca leída una notif propia (usuario o rol); ajeno → no-op. */
export async function markRead(id: string, userId: string, role: UserRole): Promise<boolean> {
  return markReadRepo(id, userId, role)
}

export async function markAllRead(userId: string, role: UserRole): Promise<number> {
  return markAllReadRepo(userId, role)
}

/**
 * Refuerzo de scoping por célula (supervisor): una notif recibida por ROL
 * (recipient_role = 'supervisor') solo se muestra si no declara una célula
 * (org-wide, ej. unmatched) o si declara la célula del supervisor. Las notif
 * dirigidas por userId ya llegan solo a los supervisores de la célula
 * correcta (cellSupervisorTargets en la entrega).
 */
function inCellScope(notification: Notification, role: UserRole, userCelula: string | null): boolean {
  if (role === "pm") return true
  const declared = typeof notification.metadata.celula === "string" ? notification.metadata.celula : null
  if (declared === null) return true
  return userCelula === null || declared === userCelula
}

/** Históricas (leídas + no leídas) del destinatario, nuevas primero. */
export async function listAllNotifications(
  userId: string,
  role: UserRole,
  userCelula: string | null,
): Promise<Notification[]> {
  const all = await listAllRepo(userId, role)
  const prefs = await getNotificationPrefs(userId)
  return all.filter((n) => {
    if (!inCellScope(n, role, userCelula)) return false
    const declared = typeof n.metadata.celula === "string" ? n.metadata.celula : null
    return isTypeEnabled(prefs, declared, n.type)
  })
}

// ---------------------------------------------------------------------------
// Detectores de vacation-requests (D12 — bell de supervisor/PM)
// ---------------------------------------------------------------------------

export type VacationSignalInput = {
  requestId: string
  celula: string
  ownerUserId: string
  memberName: string
  startDate: string
  endDate: string
  reason?: string
}

/**
 * Targets del flujo de vacaciones: supervisores de la célula del pedido
 * (fallback: el owner del member cuando la célula no tiene supervisores) +
 * la PM (D12). Devuelve los targets por userId/role para notify().
 */
async function vacationCellTargets(celula: string, ownerUserId: string): Promise<NotificationTarget[]> {
  const supervisors = await listSupervisorsByCelula(celula)
  if (supervisors.length > 0) {
    return [...supervisors.map((s) => ({ userId: s.id })), { role: "pm" } as NotificationTarget]
  }
  return [{ userId: ownerUserId }, { role: "pm" } as NotificationTarget]
}

/** Solicitud creada o re-enviada tras edición (uniqueKey por requestId). */
export async function notifyVacationRequested(input: VacationSignalInput & { edited?: boolean }): Promise<void> {
  try {
    if (!notificationsEnabled()) return
    const key = input.edited ? `vacation:${input.requestId}:requested:edit` : `vacation:${input.requestId}:requested`
    await notify({
      type: "vacation-requested",
      severity: "info",
      uniqueKey: key,
      metadata: {
        memberName: input.memberName,
        startDate: input.startDate,
        endDate: input.endDate,
        celula: input.celula,
        edited: input.edited ?? false,
      },
      targets: await vacationCellTargets(input.celula, input.ownerUserId),
    })
  } catch {
    // Best-effort: la notificación nunca rompe la solicitud.
  }
}

/** Pedido completamente aprobado (supervisor + PM). */
export async function notifyVacationApproved(input: VacationSignalInput): Promise<void> {
  try {
    if (!notificationsEnabled()) return
    await notify({
      type: "vacation-approved",
      severity: "info",
      uniqueKey: `vacation:${input.requestId}:approved`,
      metadata: {
        memberName: input.memberName,
        startDate: input.startDate,
        endDate: input.endDate,
        celula: input.celula,
      },
      targets: await vacationCellTargets(input.celula, input.ownerUserId),
    })
  } catch {
    // Best-effort.
  }
}

/** Pedido rechazado por supervisor o PM (con motivo si lo hay). */
export async function notifyVacationRejected(input: VacationSignalInput): Promise<void> {
  try {
    if (!notificationsEnabled()) return
    await notify({
      type: "vacation-rejected",
      severity: "warning",
      uniqueKey: `vacation:${input.requestId}:rejected`,
      metadata: {
        memberName: input.memberName,
        startDate: input.startDate,
        endDate: input.endDate,
        celula: input.celula,
        reason: input.reason ?? null,
      },
      targets: await vacationCellTargets(input.celula, input.ownerUserId),
    })
  } catch {
    // Best-effort.
  }
}

// ---------------------------------------------------------------------------
// Detectores de señales de login (best-effort — jamás bloquean el login)
// ---------------------------------------------------------------------------

/** Umbral de "login tardío": 12:30 UTC = 09:30 ART (Argentina sin DST). */
export const LATE_LOGIN_THRESHOLD = { hour: 12, minute: 30 } as const

/**
 * Corte de notificación de login tardío: 12:00 ART = 15:00 UTC. Después de
 * esta hora no se notifica — algunos usuarios entran tarde pero ya marcaron
 * asistencia, y avisar de un login post-mediodía no aporta.
 */
export const LATE_LOGIN_CUTOFF_MINUTES_UTC = 15 * 60

/**
 * ¿Login "notificable" como tardío? Cierto solo si entra en la ventana
 * (09:30 ART, 12:00 ART): después del umbral de tardío PERO antes del corte
 * del mediodía. Un login post-12:00 ART no genera notificación.
 */
export function isLateLogin(iso: string): boolean {
  const minutes = utcMinutesOfDay(iso)
  if (minutes < 0) return false
  return (
    minutes > LATE_LOGIN_THRESHOLD.hour * 60 + LATE_LOGIN_THRESHOLD.minute &&
    minutes < LATE_LOGIN_CUTOFF_MINUTES_UTC
  )
}

/** Señales de seguridad org-wide: todos los supers + la PM (sin fila por user). */
const ORG_WIDE_TARGETS: NotificationTarget[] = [{ role: "supervisor" }, { role: "pm" }]

/**
 * PMs que reciben el DM de Slack de login tardío (spec 2026-09): fijos, por
 * email corporativo — el sistema los resuelve en Slack con users.lookupByEmail.
 */
const PM_SLACK_EMAILS: readonly string[] = [
  "sofia.lopez@grupokelsoft.com",
  "ignacio.valerio@grupokelsoft.com",
]

/**
 * Supervisores dueños de la célula de la persona, para las señales de login
 * (late-login / ip-change / location-change). Replica el routing por célula de
 * los gaps: cada supervisor solo recibe las acciones de SUS usuarios, no las
 * de todos. La persona se resuelve a sus member rows → celula del owner →
 * listSupervisorsByCelula (fallback: el owner del member). Devuelve null si no
 * hay célula resoluble (persona sin member) → el caller decide el fallback.
 */
export async function cellSupervisorTargets(personId: string): Promise<NotificationTarget[] | null> {
  const members = await listMembersGlobalWithPerson()
  const matches = members.filter((m) => m.personId === personId)
  const supervisorIds = new Set<string>()
  for (const m of matches) {
    const supervisors = m.celula ? await listSupervisorsByCelula(m.celula) : []
    if (supervisors.length > 0) {
      for (const s of supervisors) supervisorIds.add(s.id)
    } else if (m.userId) {
      supervisorIds.add(m.userId)
    }
  }
  if (supervisorIds.size === 0) return null
  const targets: NotificationTarget[] = [...supervisorIds].map((id) => ({ userId: id }))
  targets.push({ role: "pm" })
  return targets
}
/** Targets de una señal de login: célula de la persona + PM, o org-wide si no
 * se puede atribuir a una célula (persona sin member / unmatched). */
async function scopedLoginTargets(personId: string | null): Promise<NotificationTarget[]> {
  if (personId) {
    const scoped = await cellSupervisorTargets(personId)
    if (scoped) return scoped
  }
  return ORG_WIDE_TARGETS
}

/** Label del payload: display name de la persona, o el fallback (email). */
async function personLabel(personId: string | null, fallback: string): Promise<string> {
  if (personId) {
    const person = await getPersonById(personId)
    if (person?.displayName) return person.displayName
  }
  return fallback
}

export type LoginSignalsInput = {
  logId: string
  personId: string | null
  email: string
  matched: boolean
  matchMethod: "email" | "name" | "none"
  /** ISO UTC de logged_in_at. */
  loginAt: string
  ip: string | null
}

/**
 * Detectores de login evaluados en el after() del callback OAuth:
 * late-login, unmatched (matched=0) e ip-change contra las 4 previas del
 * mismo person. Fire-and-forget: nunca lanza; gated por el flag.
 */
export async function detectLoginSignals(input: LoginSignalsInput): Promise<void> {
  try {
    if (!notificationsEnabled()) return
    const hourART = toArgTime(new Date(input.loginAt))
    const displayName = await personLabel(input.personId, input.email)

    if (isLateLogin(input.loginAt)) {
      // El login tardío solo aplica al PRIMER ingreso del día: si la persona
      // ya entró antes hoy (en horario), un re-ingreso NO debe volver a
      // notificar como tardío.
      const alreadyLoggedToday = input.personId
        ? await hasEarlierLoginToday(input.personId, input.loginAt, input.logId)
        : false
      if (!alreadyLoggedToday) {
        await notify({
          type: "late-login",
          severity: "warning",
          uniqueKey: `late-login:${input.logId}`,
          metadata: { displayName, hourART, method: input.matchMethod },
          targets: await scopedLoginTargets(input.personId),
        })
        // DM de Slack a las PMs (spec 2026-09): quién ingresó tarde, de qué
        // célula y a qué hora — siempre pasado el umbral de las 9:30 ART.
        // Fire-and-forget como el resto de la detección.
        const token = process.env.SLACK_BOT_TOKEN?.trim()
        if (token) {
          try {
            const members = await listMembersGlobalWithPerson()
            const celula = members.find((m) => m.personId === input.personId)?.celula ?? null
            await sendSlackDm(
              token,
              [...PM_SLACK_EMAILS],
              `${displayName} (${celula ?? "sin célula"}) ingresó tarde a las ${hourART}`,
            )
          } catch (error) {
            console.error("[notifications] Slack late-login DM failed:", error)
          }
        }
      }
    }

    if (!input.matched) {
      await notify({
        type: "unmatched",
        severity: "info",
        uniqueKey: `unmatched:${input.logId}`,
        metadata: { email: input.email, hourART, ip: input.ip ?? undefined },
        targets: ORG_WIDE_TARGETS,
      })
    }

    // ip-change: la IP actual no está entre las 4 previas (excluyendo el log
    // actual) y existe al menos 1 previo (primer login → sin contra qué
    // comparar → no hay señal).
    if (input.personId && input.ip) {
      const prev = await listRecentByPerson(input.personId, 4, input.logId)
      if (prev.length >= 1 && !prev.some((p) => p.ip === input.ip)) {
        await notify({
          type: "ip-change",
          severity: "warning",
          uniqueKey: `ip-change:${input.logId}`,
          metadata: {
            displayName,
            newIp: input.ip,
            previousIps: prev.map((p) => p.ip).filter((x): x is string => Boolean(x)),
          },
          targets: await scopedLoginTargets(input.personId),
        })
      }
    }
  } catch {
    // Fire-and-forget: un fallo de detección jamás rompe el login.
  }
}

export type LocationChangeInput = {
  logId: string
  personId: string | null
  /** Location resuelta por geolocate (non-null). */
  location: string
}

/**
 * Segunda pasada del after() de geolocate: si la location no-null no está
 * entre las 4 previas NO-NULL del mismo person → notifica. Sin historial o
 * location null → no hay señal. Fire-and-forget. La regla de comparación
 * vive en lib/domain/location (compartida con el dashboard /pm — design D1).
 */
export async function detectLocationChange(input: LocationChangeInput): Promise<void> {
  try {
    if (!notificationsEnabled() || !input.personId || !input.location) return
    const prev = await listRecentByPerson(input.personId, LOCATION_HISTORY_WINDOW, input.logId)
    const prevLocations = previousLocations(prev.map((p) => p.location))
    if (!isLocationChange(prevLocations, input.location)) return
    const displayName = await personLabel(input.personId, "Usuario")
    await notify({
      type: "location-change",
      severity: "warning",
      uniqueKey: `location-change:${input.logId}`,
      metadata: { displayName, newLocation: input.location, previousLocations: prevLocations },
      targets: await scopedLoginTargets(input.personId),
    })
  } catch {
    // Best-effort.
  }
}

export type IpIntelSignalInput = {
  logId: string
  personId: string | null
  email: string
  /** Intel combinada ya calculada por `lookupIpIntel` (S4). */
  intel: IpIntel
}

/**
 * Señal de VPN/proxy (migración 108): la clasificación final combinada de
 * IPinfo + IPLogs. Se evalúa en el `after()` de la intel, después de persistir
 * los datos del login. Solo notifica cuando el riesgo es `suspicious` o `vpn`
 * (S11) — `none` no genera ni fila ni badge. Fire-and-forget: nunca lanza.
 *
 * La severidad distingue el nivel: `vpn` (detección explícita, proxy o Tor) va
 * como `warning`, igual que las otras anomalías de IP; `suspicious` va como
 * `info` para no alarmar al mismo nivel que una detección confirmada.
 */
export async function detectIpIntel(input: IpIntelSignalInput): Promise<void> {
  try {
    if (!notificationsEnabled() || !shouldAlertRisk(input.intel.risk)) return
    const displayName = await personLabel(input.personId, input.email)
    const { ipinfo, iplogs, risk } = input.intel
    await notify({
      type: "vpn-proxy",
      severity: risk === "vpn" ? "warning" : "info",
      uniqueKey: `vpn-proxy:${input.logId}`,
      metadata: {
        displayName,
        risk,
        country: ipinfo?.country ?? null,
        org: ipinfo?.org ?? null,
        isVpn: iplogs?.isVpn ?? false,
        isProxy: iplogs?.isProxy ?? false,
        verdict: iplogs?.verdict ?? null,
        signals: iplogs?.signals ?? [],
      },
      targets: await scopedLoginTargets(input.personId),
    })
  } catch {
    // Fire-and-forget: un fallo de detección jamás rompe el login.
  }
}
