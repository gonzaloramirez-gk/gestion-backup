/**
 * SQLite schema mirror (task 1.3) — single source of truth for table row
 * shapes and the CHECK-constraint enums shared by the SQL migration and the
 * repos. Strict-compatible, no Next.js dependency.
 *
 * Column names follow the database snake_case; the domain types in
 * `lib/domain/*` are the camelCase mapping repos return.
 */

export const MEMBER_STATUSES = ["active", "recess"] as const
export type MemberStatus = (typeof MEMBER_STATUSES)[number]

export const TASK_STATUSES = ["queued", "in-progress", "done"] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

export const TASK_PRIORITIES = ["low", "medium", "high"] as const
export type TaskPriority = (typeof TASK_PRIORITIES)[number]

export const FEEDBACK_CATEGORIES = ["praise", "coaching", "concern"] as const
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number]

export const TIME_OFF_TYPES = ["vacation", "license", "sickness", "holiday", "sanction"] as const
export type TimeOffType = (typeof TIME_OFF_TYPES)[number]

export const TIME_OFF_STATUSES = ["pending", "approved", "rejected"] as const
export type TimeOffStatus = (typeof TIME_OFF_STATUSES)[number]

export const USER_ROLES = ["supervisor", "pm"] as const
export type UserRole = (typeof USER_ROLES)[number]

export type UserRow = {
  id: string
  username: string
  password_hash: string
  role: UserRole
  celula: string | null
  /** Email para DM de Slack (migración 055). NO unique: tests comparten cuenta. */
  slack_email: string | null
  created_at: string
}

export const SHEET_RESULTS = ["done", "found", "hard_match", "soft_match", "not_found", "no_match", "other"] as const
export type SheetResult = (typeof SHEET_RESULTS)[number]

export const SHEET_GOAL_TYPES = ["daily", "weekly", "monthly"] as const
export type SheetGoalType = (typeof SHEET_GOAL_TYPES)[number]

export type TaskSheetMemberRow = {
  task_id: string
  member_id: string
  sheet_user: string
}

export type TaskDayStatRow = {
  task_id: string
  member_id: string
  date: string
  result: SheetResult
  count: number
  avg_elapsed_seconds: number | null
  min_elapsed_seconds: number | null
  max_elapsed_seconds: number | null
  rows_with_elapsed: number
  total_gap_seconds: number
  max_gap_seconds: number
  gap_count: number
  coverage_start: string | null
  coverage_end: string | null
}

export type TaskSheetRowRow = {
  id: number
  task_id: string
  member_id: string
  date: string
  result: string
  timestamp_start: string | null
  timestamp_end: string | null
  elapsed_seconds: number | null
  sort_order: number
  /** Decisiones de la planilla 1688 (Detail JSON y atributos elegidos). */
  detail_json: string | null
  offering_att_valor_decision: string | null
  rival_att_valor_decision: string | null
  /**
   * GLOBAL_USER_PRODUCT_ID del CSV (migración 057). NULL en filas previas o
   * planillas sin la columna. El sync lo usa para ignorar la SEGUNDA copia
   * de un producto duplicado en el origen (mismo task/member/date/product).
   */
  product_id: string | null
}

export type TaskGoalRow = {
  id: string
  user_id: string
  task_id: string
  name: string
  target: number
  type: SheetGoalType
  status: "active" | "archived"
  member_ids: string
  /** Período snapshot (rollover diario); null en objetivos pre-migración 023. */
  start_date: string | null
  end_date: string | null
  created_at: string
}

export type MemberRow = {
  id: string
  user_id: string
  name: string
  role: string
  display_color: string
  status: MemberStatus
  joined_at: string
  notes: string | null
  checkin_freq_days: number
  last_checkin_at: string | null
  next_checkin_at: string
  /** Global person identity (people.id); null = same-celula homonym (manual resolution). */
  person_id: string | null
}

export type PersonRow = {
  id: string
  canonical_name: string
  display_name: string
  created_at: string
  /** Google identity (migration 028) — null until the person logs in via OAuth. */
  google_sub: string | null
  google_email: string | null
  email_verified: number | null
  given_name: string | null
  family_name: string | null
  picture: string | null
  hd: string | null
  locale: string | null
  /** Google Calendar refresh token, CIFRADO AES-256-GCM (migration 036). Null = calendario no vinculado. */
  google_refresh_token: string | null
  /** Cuándo se vinculó/actualizó el calendario por última vez. */
  google_calendar_linked_at: string | null
}

export const TASK_BANK_SCOPES = ["shared", "private"] as const
export type TaskBankScope = (typeof TASK_BANK_SCOPES)[number]

export type TaskBankRow = {
  id: string
  title: string
  link: string
  description: string | null
  scope: TaskBankScope
  /** Ordinal de orden del banco (orden explícito del supervisor). 0 = sin ordenar. */
  position: number
  /** users.id of the creator (owner of private tasks). */
  created_by: string
  created_at: string
  updated_at: string
}

export type TaskAssignmentRow = {
  id: string
  task_id: string
  person_id: string
  assign_date: string
  /** users.id of the supervisor who assigned it. */
  assigned_by: string
  /** Link frozen at assign time — bank edits never rewrite history. */
  link_snapshot: string
  /** Ordinal per (person, date) — the person's task order. 0 = sin ordenar (legacy). */
  position: number
  created_at: string
}

export type TaskOpenEventRow = {
  id: string
  assignment_id: string
  opened_at: string
  ip: string | null
  user_agent: string | null
}

export type LoginLogRow = {
  id: string
  person_id: string | null
  email: string
  logged_in_at: string
  ip: string | null
  location: string | null
  user_agent: string | null
  /** 1 = matched to a person (email or normalized name); 0 = unmatched alert. */
  matched: number
  // ─── Inteligencia de IP (migración 108) — todo nullable y best-effort ────
  /** IPinfo: país/ASN/organización de la IP. */
  ip_country: string | null
  ip_asn: string | null
  ip_org: string | null
  /** ipwho.is (migración 126): segundo proveedor de geolocalización, en paralelo. */
  ipwho_country: string | null
  ipwho_asn: string | null
  ipwho_org: string | null
  ipwho_location: string | null
  /** IPLogs: veredicto de VPN/proxy + traza de la consulta. */
  ip_is_vpn: number | null
  ip_is_proxy: number | null
  ip_verdict: string | null
  ip_score: number | null
  ip_confidence: number | null
  /** JSON array con los `type` de las señales MATCHED de IPLogs. */
  ip_signals: string | null
  ip_request_id: string | null
  /** Clasificación final combinada: 'none' | 'suspicious' | 'vpn'. */
  ip_risk: string | null
}

export const GAP_JUSTIFICATION_STATUSES = ["active", "voided"] as const
export type GapJustificationStatus = (typeof GAP_JUSTIFICATION_STATUSES)[number]

/**
 * Justificación de un bache (migrations 065/066) — motivo + link opcional
 * sobre una ventana concreta. Sheets ancla a (task, member, fecha,
 * desde→hasta) con person_id NULL; Supabase ancla a (task, person, fecha,
 * desde→hasta) con member_id "" y person_id = people.id. Motivo/link son
 * inmutables: anular solo marca status='voided' con voided_at.
 */
export type GapJustificationRow = {
  id: string
  task_id: string
  member_id: string
  /** people.id para Supabase; NULL para sheets (migración 066). */
  person_id: string | null
  /** Jornada del bache (YYYY-MM-DD, wall-clock local de la planilla). */
  gap_date: string
  /** Inicio/fin de la ventana justificada ("HH:MM"). */
  window_from: string
  window_to: string
  minutes: number
  motive: string
  link: string | null
  /** users.id del supervisor autor. */
  author_user_id: string
  status: GapJustificationStatus
  /**
   * Tipo de anclaje (migración 083): 'window' = bache (default, incluye las
   * filas previas), 'excess' = justificación de exceso por período.
   */
  anchor_kind: string
  /** Jornada del exceso (YYYY-MM-DD) — NULL en justificaciones de bache (083). */
  excess_date: string | null
  /** Período del exceso ('morning' | 'afternoon') — NULL en bache (083). */
  excess_period: string | null
  created_at: string
  voided_at: string | null
}

/**
 * Bucket de exceso acumulado por (persona, tarea, fecha, período) — migración
 * 082. `scope_key` = `member:<id>` (planilla) o `person:<id>` (Supabase);
 * `excess_seconds` nunca supera `cap_seconds` (default 3600 s por período).
 */
export type GapExcessBucketRow = {
  id: string
  scope_key: string
  task_id: string
  bucket_date: string
  /** 'morning' (09:15–13:00) | 'afternoon' (14:00–17:00) ART. */
  period: string
  excess_seconds: number
  cap_seconds: number
  computed_at: string
}

export const NOTIFICATION_TYPES = [
  "late-login",
  "unmatched",
  "ip-change",
  "location-change",
  "vpn-proxy",
  "gap",
  "bache-accumulated",
  "sync-error",
  "meeting-new",
  "meeting-now",
  "vacation-requested",
  "vacation-approved",
  "vacation-rejected",
  "productivity-hours",
] as const
export type NotificationType = (typeof NOTIFICATION_TYPES)[number]

export const NOTIFICATION_SEVERITIES = ["info", "warning", "critical"] as const
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITIES)[number]

export type NotificationRow = {
  id: string
  recipient_user_id: string | null
  recipient_role: UserRole | null
  type: NotificationType
  severity: NotificationSeverity
  /** JSON string — payload por tipo de señal (ver lib/services/notifications). */
  metadata: string
  unique_key: string
  read_at: string | null
  created_at: string
}

export type TaskRow = {
  id: string
  /** Creator (audit) — tasks are NOT tenant-owned anymore. */
  created_by: string
  /** Creator username (LEFT JOIN users) — only present on joined queries. */
  created_by_username?: string | null
  title: string
  description: string | null
  priority: TaskPriority
  status: TaskStatus
  due_date: string | null
  completed_at: string | null
  sheet_url: string | null
  last_synced_at: string | null
  last_sync_error: string | null
  /**
   * Umbral mínimo (segundos) para contar un bache — por tarea (migración 029).
   * DEPRECADO (R1.3, migración 081): ya no es la base del modelo; se conserva
   * por el histórico y el sello del payload derivado 072.
   */
  gap_threshold_seconds: number
  /**
   * Máximo tolerable de inactividad por tarea (migración 081). Base del nuevo
   * modelo de exceso: cada pieza < 10 min aporta `max(0, pieza − este valor)`.
   * Las tareas existentes conservaron su `gap_threshold_seconds` en el backfill.
   */
  max_gap_tolerance_seconds: number
  /** Iniciativa archivada (ISO): no se sincroniza, el historial se conserva (migración 048). */
  archived_at: string | null
  /** Mapa de columnas de la hoja (JSON crudo; lo parsea el servicio — migración 048). */
  sheet_column_map: string | null
  /**
   * sha256 hex del CSV de la última corrida completa (migración 070, CAPA 1):
   * el tick lo compara para saltear los SELECTs pesados cuando la hoja no
   * cambió. NULL = desconocido → corrida completa.
   */
  sheet_csv_hash: string | null
  /** Monotonic semantic revision; excludes operational last_synced_at ticks. */
  sheet_content_version: number
  created_at: string
}

export type ProgressRow = {
  id: string
  task_id: string
  value: number
  progress_date: string
  note: string | null
  created_at: string
  created_sequence: number
}

export type FeedbackRow = {
  id: string
  member_id: string
  rating: number
  content: string
  category: FeedbackCategory
  created_at: string
  created_sequence: number
}

export type SnippetRow = {
  id: string
  title: string
  description: string | null
  content: string
  usage_count: number
  last_used_at: string | null
  last_used_sequence: number | null
  created_at: string
  created_sequence: number
}

export type TimeOffRow = {
  id: string
  user_id: string
  member_id: string
  start_date: string
  end_date: string
  type: TimeOffType
  status: TimeOffStatus
  note: string | null
  created_at: string
}

/**
 * Apercibimiento (migrations 117/118) — registro disciplinario person-scoped,
 * un escalón por debajo de la sanción. NO es una ausencia: vive en su propia
 * tabla y no participa de `time_off` ni de sus guards.
 *
 * Baja lógica: `deleted_at`/`deleted_by` conservan la fila para auditoría y
 * la sacan de las listas. `created_at` es inmutable; `updated_at` se mueve en
 * cada edición y en la baja.
 */
export type ReprimandRow = {
  id: string
  person_id: string
  /** ISO date (YYYY-MM-DD) del día en que se emitió. Sin fecha de fin. */
  date: string
  note: string
  /** users.id de quien lo cargó (supervisor o PM), si se conoce. */
  created_by: string | null
  created_at: string
  updated_at: string | null
  deleted_at: string | null
  deleted_by: string | null
}

/** Licencia oficial de PeopleForce (migrations 058/059) — espejo person-scoped, solo lectura. */
export type PeopleForceLeaveRow = {
  /** PF leave_requests.id (external, string). */
  id: string
  person_id: string
  member_id: string
  /** Raw PF leave_type label ("Vacaciones", "Enfermedad", …). */
  leave_type: string
  starts_on: string
  ends_on: string
  half_day: "morning" | "afternoon" | null
  /** Defensivo: solo se persisten licencias oficiales (REQ-1). */
  official: number
  employee_email: string
  /** Nombre del empleado del payload PF (migration 059, null en filas pre-059). */
  employee_name: string | null
  /** Comentario del payload PF (migration 059, null en filas pre-059). */
  comment: string | null
  /** Array JSON [{id, fullName, state}] completo — sin filtrar (migration 059). */
  approvals_json: string
  /** Array JSON [{filename, url, expires_at}] (migration 059). */
  attachments_json: string
  created_at: string
  updated_at: string
}

/** Desactivación manual de una licencia PeopleForce (migration 107). */
export type PeopleForceLeaveCancellationRow = {
  /** PF leave_requests.id (FK lógica a peopleforce_leaves.id). */
  pf_id: string
  /** users.id que la desactivó (supervisor o PM). */
  cancelled_by: string | null
  cancelled_at: string
  reason: string | null
}

/** Empleado de PF sin match a persona/member (migration 058) — reporte PM-only. */
export type PeopleForceUnmatchedRow = {
  /** PF leave_requests.id (external, string). */
  id: string
  employee_name: string
  email: string
  leave_type: string
  starts_on: string
  ends_on: string
  created_at: string
}

export type CheckInRow = {
  id: string
  member_id: string
  checkin_date: string
  semaphore: "green" | "yellow" | "red" | null
  note: string | null
  created_at: string
}

export type TrackingRecordRow = {
  id: string
  user_id: string
  member_id: string
  rating: number | null
  content_html: string
  record_date: string
  created_at: string
  created_sequence: number
  updated_at: string | null
}

export type TrackingTaskRow = {
  id: string
  user_id: string
  record_id: string
  title: string
  description: string | null
  progress: number
  created_at: string
}

export const EVALUATION_AREA_IDS = [
  "compliance",
  "quality",
  "communication",
  "proactivity",
  "teamwork",
  "attitude",
] as const
export type EvaluationAreaId = (typeof EVALUATION_AREA_IDS)[number]

export type TrackingEvaluationRow = {
  id: string
  user_id: string
  record_id: string
  area_id: EvaluationAreaId
  score: number
  max_score: number
  weight: number
  created_at: string
}

export type BoardRow = {
  id: string
  user_id: string
  name: string
  scene_json: string
  created_at: string
  updated_at: string
}

export type AttendanceRow = {
  id: string
  user_id: string
  member_id: string
  date: string
  /** Wall-clock time (HH:MM) when the mark was made; null for pre-migration rows. */
  marked_at: string | null
  created_at: string
}

export const ATTENDANCE_JUSTIFICATION_STATUSES = ["active", "voided"] as const
export type AttendanceJustificationStatus = (typeof ATTENDANCE_JUSTIFICATION_STATUSES)[number]

/**
 * Justificación de inasistencia (migration 109) — una fila por (member,
 * fecha): la persona NO ingresó y el supervisor/PM deja constancia. Tipo
 * predefinido (reusa los tipos de time-off) + texto libre inmutable: anular
 * solo marca status='voided' con voided_at; re-justificar es fila NUEVA.
 */
export type AttendanceJustificationRow = {
  id: string
  user_id: string
  member_id: string
  /** Jornada justificada (YYYY-MM-DD). */
  date: string
  /** 'absence' (no ingresó) | 'late' (primer ingreso tardío) — migration 110. */
  kind: string
  /**
   * Uno de TIME_OFF_TYPES (vacation/license/sickness/holiday/sanction).
   * NULL en las justificaciones de tardío, que llevan solo motivo
   * (migration 111).
   */
  justification_type: string | null
  motive: string
  /** users.id del autor (supervisor dueño o PM). */
  author_user_id: string
  status: AttendanceJustificationStatus
  created_at: string
  voided_at: string | null
}

export type MigrationRow = {
  version: string
  applied_at: string
}

/** Reunión de Google Calendar persistida (migration 037) — solo lectura. */
export type MeetingRow = {
  id: string
  person_id: string
  google_event_id: string
  title: string | null
  start: string
  end: string
  date_art: string
  status: string
  created_at: string
  updated_at: string
}

export const VACATION_STATUSES = ["pending", "approved", "rejected"] as const
export type VacationStatus = (typeof VACATION_STATUSES)[number]

/** Solicitud de vacaciones (migration 039) — doble aprobación por columnas. */
export type VacationRequestRow = {
  id: string
  user_id: string
  member_id: string
  celula: string
  start_date: string
  end_date: string
  blocks: number
  status_supervisor: VacationStatus
  status_pm: VacationStatus
  rejection_reason: string | null
  cancelled_at: string | null
  created_at: string
  updated_at: string
}

/** Config por usuario (migration 040) — antigüedad y máx de bloques. */
export type VacationUserConfigRow = {
  member_id: string
  seniority_years: number
  max_blocks: number
  updated_by: string
  updated_at: string
}

/** Feriado cacheado (migration 041) — api | override | fallback | manual. */
export type HolidayRow = {
  date: string
  name: string
  type: string
  source: "api" | "override" | "fallback" | "manual"
}

export const SUPERVISOR_VACATION_STATUSES = ["pending", "approved", "cancelled"] as const
export type SupervisorVacationStatus = (typeof SUPERVISOR_VACATION_STATUSES)[number]

/** Vacaciones de supervisores (migration 047) — sin rechazo: pending | approved | cancelled. */
export type SupervisorVacationRequestRow = {
  id: string
  user_id: string
  celula: string
  status: SupervisorVacationStatus
  cancelled_at: string | null
  created_at: string
  updated_at: string
}

/** Bloque de 7 días de una vacación de supervisor (migration 047). */
export type SupervisorVacationBlockRow = {
  request_id: string
  start_date: string
  end_date: string
  excl_end: string | null
}

/** Config por supervisor (migration 047) — máx de bloques (2 default, 3 a elección de la PM). */
export type SupervisorVacationConfigRow = {
  user_id: string
  max_blocks: number
  updated_by: string
  updated_at: string
}

/** Vínculo manual RPC → persona (migration 053) — una fila por rpc_username normalizado. */
export type RpcPersonLinkRow = {
  rpc_username: string
  person_id: string
  created_by: string | null
  created_at: string
}

/** Estado diario del saludo de asignaciones por Slack (migration 054) — una fila por (persona, fecha ART). */
export type SlackAssignGreetedRow = {
  person_id: string
  date: string
  followups: number
  updated_at: string
}

/** Candidato manual de guardias (migration 059) — una fila por (célula, persona). */
export type WeekendManualCandidateRow = {
  id: string
  celula: string
  person_id: string
  day_choice: "both" | "saturday" | "sunday" | "none"
  created_by: string | null
  created_at: string
}

/** Catálogo de iniciativas de seguimiento (migration 049) — una fila por schema_id. */
export type InitiativeRow = {
  schema_id: string
  name: string
  team_owner: string | null
  bu: string | null
  track: string | null
  /**
   * Máximo tolerable de inactividad (segundos) de la iniciativa de plataforma
   * (migración 085): base del modelo de exceso (`max(0, pieza − este valor)`
   * por pieza < 10 min). Espejo de `tasks.max_gap_tolerance_seconds` (081);
   * default 120 = backstop de DDL (la edición lo exige, sin default
   * silencioso). Pre-085: ausente → se lee como 120 (fallback defensivo).
   */
  max_gap_tolerance_seconds: number
  /**
   * Archivada (ISO, migración 085): el sync la saltea pero el historial se
   * conserva (espejo de `tasks.archived_at`, 048). NULL = activa.
   */
  archived_at: string | null
  created_at: string
  updated_at: string
}

/** Entrega de tarea de iniciativa (migrations 050/052) — una fila por ENTREGA: PK compuesta (schema_id, event_id) porque el event_id de la RPC es único por iniciativa, no global. */
export type InitiativeDeliveryRow = {
  event_id: number
  schema_id: string
  task_id: string
  rpc_user_id: string | null
  rpc_username: string
  rpc_full_name: string | null
  task_type: string | null
  submitted_at: string
  art_date: string
  duration_seconds: number
  attempt_number: number
  team_owner: string | null
  bu: string | null
  track: string | null
  activity: string | null
  /**
   * Nombre de la iniciativa (JOIN con initiatives, no columna real — solo
   * presente en filas de listDeliveries*; null si no está catalogada).
   */
  initiative_name?: string | null
}

/**
 * Aggregate row (migration 077) — one row per (art_date, schema_id,
 * normalized rpc_username). Column names follow the DB snake_case like the
 * rest of this file. `rpc_username` holds the JS-normalized key
 * (`normalizeDeliveryUsername`), never the raw RPC casing.
 */
export type InitiativeDeliveryDailyRow = {
  art_date: string
  schema_id: string
  rpc_username: string
  done_count: number
  retry_count: number
  sum_duration: number
  rpc_full_name: string | null
  last_submitted_at: string | null
  /**
   * ISO del inicio más temprano del día (migración 103):
   * MIN(submitted_at − duration_seconds) de las entregas ganadoras, con la
   * regla `toInterval` (span que cruza la medianoche ART no cuenta); null sin
   * ganadoras con span válido.
   */
  first_start_at: string | null
  /**
   * Bruto VÁLIDO del día (migración 104): Σ duración de las ganadoras con span
   * válido (`toInterval`) — excluye tareas dejadas abiertas que cruzan la
   * medianoche ART. Es el "bruto trabajado" de /analytics; `sum_duration`
   * queda como el bruto crudo histórico de los consumidores previos.
   */
  sum_valid_duration: number
  /**
   * Nombre de la iniciativa (JOIN con initiatives, no columna real — solo
   * presente en filas de listDeliveryDailyByRange; null si no está catalogada).
   */
  initiative_name?: string | null
}

/**
 * Métricas precomputadas por iniciativa y usuario (migración 084). Las escribe
 * el worker en un batch por sync (M1.1) y las vistas las leen por PK; la tabla
 * es descartable y se recomputa entera (M3.2). `user_key` es la clave
 * normalizada del usuario; `source` = 'sheet' | 'supabase'.
 */
export type InitiativeUserMetricsRow = {
  initiative_id: string
  user_key: string
  source: string
  tasks_done: number
  sum_task_seconds: number
  avg_task_seconds: number
  bache_seconds: number
  bache_days: number
  avg_bache_seconds: number
  computed_at: string
}

/**
 * Agregado diario de bache de Supabase (migración 084) — una fila por
 * (art_date, schema_id, rpc_username NORMALIZADO), espejo de
 * `initiative_delivery_daily` (077). Mantenido junto a `recomputeDeliveryDaily`.
 */
export type InitiativeDailyGapStatsRow = {
  art_date: string
  schema_id: string
  rpc_username: string
  bache_seconds: number
  bache_count: number
  computed_at: string
}

/**
 * Agregado horario (105) — TABLA HISTÓRICA sin pipeline: el comparativo "% de
 * trabajo por hora" se quitó de /analytics (2026-10-13, "no aporta") y con él
 * sus writers/lectores. La tabla puede eliminarse con una migración futura si
 * se confirma que no vuelve.
 */
export type InitiativeDeliveryHourlyRow = {
  art_date: string
  schema_id: string
  rpc_username: string
  /** Hora ART (0..23) del inicio del span válido. */
  hour: number
  /** Segundos de duración atribuidos a esa hora. */
  seconds: number
}

// ---------------------------------------------------------------------------
// Guardias de finde (migration 058) — encuesta de disponibilidad de Slack,
// reacciones categorizadas, asignaciones reales y quota por fecha.
// ---------------------------------------------------------------------------

export const WEEKEND_DAY_CHOICES = ["both", "saturday", "sunday", "none", "conflict", "friday", "monday", "tuesday"] as const
export type WeekendDayChoice = (typeof WEEKEND_DAY_CHOICES)[number]

/** Encuesta de disponibilidad detectada en un canal (upsert por channel+ts). */
export type WeekendPollRow = {
  id: string
  channel_id: string
  message_ts: string
  /** ISO best-effort parseado del texto (null = editable después). */
  saturday_date: string | null
  sunday_date: string | null
  /**
   * Tercera fecha best-effort (migración 093): viernes o lunes feriado pegado
   * al finde. NULL = ventana normal de 2 días.
   */
  extra_date: string | null
  /**
   * Lista ISO COMPLETA de los días de la encuesta (migración 119), p. ej.
   * `["2026-11-07","2026-11-08","2026-11-09","2026-11-10"]`. NULL = finde
   * normal o poll viejo (`extra_date` sigue mandando por compat).
   */
  days_json?: string | null
  /** Texto crudo del mensaje — SIEMPRE se guarda (reparseable). */
  raw_text: string
  scanned_at: string
}

/** Reacción categorizada por usuario (una fila por poll + slack_user). */
export type WeekendPollReactionRow = {
  id: string
  poll_id: string
  slack_user_id: string
  /** people.id resuelto (email o vínculo manual); NULL = sin vincular. */
  person_id: string | null
  day_choice: WeekendDayChoice
  available_days?: string | null
  /** 1 = el usuario reaccionó con más de una elección (day_choice = mayor prioridad). */
  conflict: number
  created_at: string
}

/** Asignación REAL del finde — fuente de verdad de "trabajó el finde pasado". */
export type WeekendAssignmentRow = {
  id: string
  date: string
  person_id: string
  created_by: string | null
  created_at: string
  /** 1 = supervisor de guardia ese día (migración 060); 0 = resto. */
  is_on_duty: number
}

/** Cupo de guardias por fecha (dinámico; fecha sin fila = default de la UI). */
export type WeekendQuotaRow = {
  date: string
  slots: number
}

/** Mapa célula → canal de Slack de la encuesta. */
export type WeekendChannelRow = {
  celula: string
  channel_id: string
  updated_at: string
}

/** Vínculo manual slack_user_id → persona (fallback del matching por email). */
export type SlackPersonLinkRow = {
  slack_user_id: string
  person_id: string
  created_by: string | null
  created_at: string
}

/** Borrador persistido de guardias (migration 061) — una fila por finde. */
export type WeekendDraftRow = {
  weekend_key: string
  saturday_date: string
  sunday_date: string
  payload: string
  updated_by: string | null
  updated_by_name: string | null
  updated_at: string
  version: number
}

/**
 * Estado autoritativo del tablero de guardias (migration 067) — una fila por
 * tablero. `payload` JSON = `{ rows: Array<{sab, dom}>, onDuty: string[] }`;
 * `revision` es monótona y la usa el cliente para el polling de cambios.
 * `weekend_key` (migration 068) = fin de semana vigente (`sábado|domingo` ISO);
 * `cleaned_weekend_key` = último finde ya limpiado (guard de idempotencia).
 */
export type WeekendBoardStateRow = {
  id: string
  payload: string
  revision: number
  weekend_key: string | null
  cleaned_weekend_key: string | null
  updated_at: string
}

/** Pedido de sync de guardias para el worker VPS (migration 062). */
export type WeekendSyncRequestRow = {
  id: string
  kind: "scan" | "post"
  status: "pending" | "running" | "done" | "error"
  payload: string
  requested_by: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
  result: string | null
}

/** Async ingest job for Sheets pushes, consumed by the worker VPS (migration 079). */
export type IngestJobRow = {
  id: string
  planilla: string
  payload: string
  status: "pending" | "running" | "done" | "error"
  attempts: number
  created_at: string
  started_at: string | null
  finished_at: string | null
  result: string | null
}

// ---------------------------------------------------------------------------
// API tokens externos (migration 094) — un token por supervisor para crear
// feedback vía POST /api/feedback. Solo se guarda el sha256 hex del token.
// ---------------------------------------------------------------------------

export type ApiTokenRow = {
  id: string
  user_id: string
  /** sha256 hex del token en claro — el token nunca se persiste. */
  token_hash: string
  label: string | null
  created_at: string
  /** NULL = activo; ISO = revocado (nunca se borra). */
  revoked_at: string | null
}

/** Idempotencia del endpoint de feedback por (user_id, idempotency_key). */
export type ApiFeedbackRequestRow = {
  id: string
  user_id: string
  idempotency_key: string
  record_id: string
  created_at: string
}

// ---------------------------------------------------------------------------
// Horas de productividad (migration 124)
// ---------------------------------------------------------------------------

/** Fila de la lista de habilitados que administra el project manager. */
export type ProductivityHoursMemberRow = {
  id: string
  email: string
  person_id: string | null
  added_by_user_id: string
  added_at: string
  revoked_by_user_id: string | null
  revoked_at: string | null
}

/** Fila de un intervalo declarado. `ended_at` NULL = intervalo abierto. */
export type ProductivityHourRow = {
  id: string
  person_id: string
  /** Jornada ART del inicio (YYYY-MM-DD); el intervalo nunca cruza el día. */
  started_date: string
  started_at: string
  ended_at: string | null
  closed_reason: string | null
  source: string
  created_by_user_id: string
  created_at: string
  updated_at: string
  voided_at: string | null
}
