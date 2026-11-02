"use client"

/**
 * Gráfico de área por iniciativa: eje X = franjas horarias del turno, eje Y =
 * tareas por usuario activo (promedio). El eje Y queda FIJO (`yDomain=[0,
 * yMax]` del builder) así cambiar el selector NO re-escala la curva.
 *
 * Selector con buscador (Combobox del design system): una célula entera o un
 * usuario. Serie 1 = `Promedio iniciativa` (siempre, verde = línea de
 * referencia); Serie 2 = la selección (azul). Arranca en la célula que se está
 * viendo (`celula`) si está en los datos; si no, la primera opción.
 *
 * Cero queries: todo sale del `hourlyTasks` YA calculado por el server. El
 * tooltip aclara los minutos disponibles de las franjas parciales (45′ / 5′).
 */

import { useMemo, useState } from "react"

import { PM_SEMANTIC } from "@/components/feature/pm-dashboard/mono-charts"
import {
  Combobox,
  ComboboxContent,
  ComboboxCollection,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox"
import { MonoRoundedAreaChart } from "@/components/ui/mono-rounded-area"
import type {
  InitiativeHourlyTasks,
  InitiativeHourlyUser,
} from "@/lib/domain/initiative-hourly-tasks"

export type HourlySelection =
  | { kind: "celula"; celula: string }
  | { kind: "member"; memberId: string }

/** Valor serializado del selector (clave única entre grupos). */
export function hourlySelectionValue(selection: HourlySelection): string {
  return selection.kind === "celula" ? `celula:${selection.celula}` : `member:${selection.memberId}`
}

/** Parsea el valor del selector; null si no matchea ninguna opción conocida. */
export function parseHourlySelection(
  hourly: InitiativeHourlyTasks,
  value: string,
): HourlySelection | null {
  if (value.startsWith("celula:")) {
    const celula = value.slice("celula:".length)
    return hourly.celulas.some((entry) => entry.celula === celula) ? { kind: "celula", celula } : null
  }
  if (value.startsWith("member:")) {
    const memberId = value.slice("member:".length)
    return hourly.usuarios.some((entry) => entry.memberId === memberId) ? { kind: "member", memberId } : null
  }
  return null
}

/**
 * Selección inicial: la célula en vista si está en los datos, si no la primera
 * célula, si no el primer usuario. null sin opciones. Con
 * `includeCelulas=false` (Shipping: sin desglose por célula) salta directo a
 * los usuarios.
 */
export function defaultHourlySelection(
  hourly: InitiativeHourlyTasks,
  celula?: string | null,
  options?: { includeCelulas?: boolean },
): HourlySelection | null {
  const includeCelulas = options?.includeCelulas ?? true
  if (includeCelulas) {
    if (celula && hourly.celulas.some((entry) => entry.celula === celula)) {
      return { kind: "celula", celula }
    }
    const firstCelula = hourly.celulas[0]
    if (firstCelula) return { kind: "celula", celula: firstCelula.celula }
  }
  const firstUser = hourly.usuarios[0]
  if (firstUser) return { kind: "member", memberId: firstUser.memberId }
  return null
}

function userById(hourly: InitiativeHourlyTasks, memberId: string): InitiativeHourlyUser | undefined {
  return hourly.usuarios.find((entry) => entry.memberId === memberId)
}

/** Label display de una opción del selector (clave serializada → texto). */
export function hourlyOptionLabel(hourly: InitiativeHourlyTasks, value: string): string {
  if (value.startsWith("celula:")) return `Célula ${value.slice("celula:".length)}`
  const user = userById(hourly, value.slice("member:".length))
  return user?.personName ?? value
}

/** Grupos del selector con buscador: `Células` + `Usuarios` (claves serializadas). */
export function hourlyComboGroups(
  hourly: InitiativeHourlyTasks,
  options?: { includeCelulas?: boolean },
): Array<{ value: string; items: string[] }> {
  const includeCelulas = options?.includeCelulas ?? true
  return [
    ...(includeCelulas && hourly.celulas.length > 0
      ? [{ value: "Células", items: hourly.celulas.map((entry) => `celula:${entry.celula}`) }]
      : []),
    ...(hourly.usuarios.length > 0
      ? [{ value: "Usuarios", items: hourly.usuarios.map((entry) => `member:${entry.memberId}`) }]
      : []),
  ]
}

/** Label de la serie seleccionada ("Célula X" / "Usuario Y"). */
export function hourlySelectionLabel(hourly: InitiativeHourlyTasks, selection: HourlySelection): string {
  if (selection.kind === "celula") return `Célula ${selection.celula}`
  const user = userById(hourly, selection.memberId)
  return `Usuario ${user?.personName ?? selection.memberId}`
}

/** Valores por franja de la selección (0 si la selección no tiene datos). */
export function hourlySelectionValues(
  hourly: InitiativeHourlyTasks,
  selection: HourlySelection,
): number[] {
  if (selection.kind === "celula") {
    return hourly.celulas.find((entry) => entry.celula === selection.celula)?.values ?? hourly.buckets.map(() => 0)
  }
  return userById(hourly, selection.memberId)?.values ?? hourly.buckets.map(() => 0)
}

/** Filas del chart: franja + las 2 series (iniciativa y selección). */
export function hourlyChartRows(
  hourly: InitiativeHourlyTasks,
  selection: HourlySelection | null,
): Array<{ franja: string; iniciativa: number; seleccion: number }> {
  const selected = selection ? hourlySelectionValues(hourly, selection) : hourly.buckets.map(() => 0)
  return hourly.buckets.map((bucket, index) => ({
    franja: bucket.label,
    iniciativa: hourly.iniciativa[index] ?? 0,
    seleccion: selected[index] ?? 0,
  }))
}

/** Las 2 series del chart: `Promedio iniciativa` (siempre) + la selección. */
export function hourlyChartSeries(
  hourly: InitiativeHourlyTasks,
  selection: HourlySelection | null,
): Array<{ key: string; label: string }> {
  return [
    { key: "iniciativa", label: "Promedio iniciativa" },
    { key: "seleccion", label: selection ? hourlySelectionLabel(hourly, selection) : "Selección" },
  ]
}

/** true si la iniciativa tiene alguna tarea dentro de las franjas del turno. */
export function hourlyHasMovement(hourly: InitiativeHourlyTasks): boolean {
  return hourly.iniciativa.some((value) => value > 0)
}

export type InitiativeHourlyChartProps = {
  hourly: InitiativeHourlyTasks
  /** Célula en vista: pre-selección del selector si está en los datos. */
  celula?: string | null
  height?: number
  /**
   * Shipping: sin desglose por célula — el selector solo ofrece usuarios y el
   * promedio de la iniciativa (nada de comparar células).
   */
  hideCelulaBreakdown?: boolean
}

export function InitiativeHourlyChart({ hourly, celula, height = 240, hideCelulaBreakdown = false }: InitiativeHourlyChartProps) {
  const includeCelulas = !hideCelulaBreakdown
  const initial = useMemo(
    () => defaultHourlySelection(hourly, celula, { includeCelulas }),
    [hourly, celula, includeCelulas],
  )
  const [value, setValue] = useState<string | null>(initial ? hourlySelectionValue(initial) : null)

  const selection = value ? parseHourlySelection(hourly, value) : null
  const effective = selection ?? initial
  const rows = useMemo(() => hourlyChartRows(hourly, effective), [hourly, effective])
  const series = useMemo(() => hourlyChartSeries(hourly, effective), [hourly, effective])

  // Selector con buscador (decisión 2026-09: con ~90 usuarios el Select plano
  // obligaba a scrollear). Grupos estables Células/Usuarios; el filtrado
  // matchea por label visible (nombre), no por la clave serializada.
  const comboGroups = useMemo(() => hourlyComboGroups(hourly, { includeCelulas }), [hourly, includeCelulas])
  const comboFilter = useMemo(
    () => (itemValue: string, query: string): boolean =>
      hourlyOptionLabel(hourly, itemValue).toLowerCase().includes(query.trim().toLowerCase()),
    [hourly],
  )

  const bucketByLabel = useMemo(
    () => new Map(hourly.buckets.map((bucket) => [bucket.label, bucket])),
    [hourly.buckets],
  )
  const tooltipLabel = (label: string): string => {
    const bucket = bucketByLabel.get(label)
    if (!bucket || (bucket.minutes !== 45 && bucket.minutes !== 5)) return label
    return `${label} · ${bucket.minutes}′ disponibles`
  }

  if (!hourlyHasMovement(hourly) || !effective) return null

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[15px] font-semibold text-foreground">Tareas por franja horaria</p>
          <p className="text-xs leading-snug text-muted-foreground">
            Promedio de tareas por usuario activo en cada franja del turno (1 tarea = 1 unidad de trabajo, contada en la
            franja donde inicia). El eje Y queda fijo para comparar sin re-escalar.
          </p>
        </div>
        <div className="shrink-0">
          <Combobox
            items={comboGroups}
            value={value}
            onValueChange={(next) => setValue(next)}
            itemToStringLabel={(itemValue: string) => hourlyOptionLabel(hourly, itemValue)}
            filter={comboFilter}
          >
            {/* Trigger = el valor elegido; el BUSCADOR vive DENTRO del dropdown
                (patrón buscador interno, decisión 2026-09). */}
            <ComboboxTrigger
              aria-label={includeCelulas ? "Comparar célula o usuario" : "Comparar usuario"}
              className="flex h-7 w-fit min-w-44 items-center justify-between gap-1.5 rounded-lg border border-input bg-transparent px-2.5 text-sm whitespace-nowrap outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30 dark:hover:bg-input/50"
            >
              {effective ? hourlySelectionLabel(hourly, effective) : "Elegir"}
            </ComboboxTrigger>
            <ComboboxContent>
              <ComboboxInput
                autoFocus
                placeholder={includeCelulas ? "Buscar célula o usuario…" : "Buscar usuario…"}
                aria-label={includeCelulas ? "Buscar célula o usuario" : "Buscar usuario"}
                className="w-full"
                showTrigger={false}
              />
              <ComboboxEmpty>Sin coincidencias.</ComboboxEmpty>
              <ComboboxList>
                {(group: { value: string; items: string[] }) => (
                  <ComboboxGroup key={group.value} items={group.items}>
                    <ComboboxLabel>{group.value}</ComboboxLabel>
                    <ComboboxCollection>
                      {(itemValue: string) => (
                        <ComboboxItem key={itemValue} value={itemValue}>
                          {hourlyOptionLabel(hourly, itemValue)}
                        </ComboboxItem>
                      )}
                    </ComboboxCollection>
                  </ComboboxGroup>
                )}
              </ComboboxList>
            </ComboboxContent>
          </Combobox>
        </div>
      </div>
      <MonoRoundedAreaChart
        data={rows}
        xKey="franja"
        series={series}
        // Promedio de la iniciativa = verde (línea de referencia, semántico
        // trabajo/puntualidad); la selección = azul (decisión 2026-09: el
        // promedio ya no va en gris).
        colors={[PM_SEMANTIC.onTime, PM_SEMANTIC.justified]}
        height={height}
        yDomain={[0, hourly.yMax]}
        tooltipLabel={tooltipLabel}
      />
    </div>
  )
}
