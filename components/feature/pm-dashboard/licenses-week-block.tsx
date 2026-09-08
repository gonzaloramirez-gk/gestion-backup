"use client"

import { useState } from "react"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { ChevronLeftIcon, ChevronRightIcon, Loader2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { BlockCard } from "./blocks"
import type { LicensesWeekDay } from "@/lib/services/peopleforce"

/** Límites de navegación — espejo del clamp del server (route.ts). */
const OFFSET_MIN = -8
const OFFSET_MAX = 8

/** Meses cortos es-AR para el label de rango ("7–11 sep", "29 sep – 3 oct"). */
const MONTHS_ES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"] as const

/**
 * Rango visible de la semana a partir de sus días: mismo mes → "7–11 sep";
 * cruce de mes → "29 sep – 3 oct". Se calcula client-side de los `days`
 * (el server manda ISO puros, sin label).
 */
export function licensesWeekRangeLabel(days: LicensesWeekDay[]): string {
  const first = days[0]
  const last = days[days.length - 1]
  if (!first || !last) return ""
  const firstDay = Number(first.date.slice(8, 10))
  const firstMonth = Number(first.date.slice(5, 7))
  const lastDay = Number(last.date.slice(8, 10))
  const lastMonth = Number(last.date.slice(5, 7))
  if (firstMonth === lastMonth) return `${firstDay}–${lastDay} ${MONTHS_ES[firstMonth - 1]}`
  return `${firstDay} ${MONTHS_ES[firstMonth - 1]} – ${lastDay} ${MONTHS_ES[lastMonth - 1]}`
}

type LicensesWeekPayload = { offset: number; days: LicensesWeekDay[] }

/**
 * Mini calendario "Licencias de la semana" del dashboard PM, navegable por
 * semanas: flechas ‹ › (fetch a /api/pm/licenses-week?offset=N) con transición
 * slide+fade direccional (mismo easing Apple del bento) y spinner en el header
 * mientras carga — la semana anterior queda visible hasta que llega la nueva,
 * sin flashes ni saltos. Error discreto que mantiene la semana anterior. La
 * píldora "Esta semana" vuelve al offset 0. El resaltado de hoy viene del
 * server (isToday) y solo se enciende en la semana actual. Tercera columna
 * de la zona roja (ver view.tsx): cada día es una FILA compacta (no 5
 * columnas) porque en card angosta las columnas cortan los nombres.
 */
export function LicensesWeekBlock({ days: initialDays }: { days: LicensesWeekDay[] }) {
  const [days, setDays] = useState(initialDays)
  const [offset, setOffset] = useState(0)
  const [direction, setDirection] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reduceMotion = useReducedMotion()

  const total = days.reduce((sum, day) => sum + day.leaves.length, 0)

  async function goTo(next: number): Promise<void> {
    if (loading || next === offset) return
    setDirection(next > offset ? 1 : -1)
    setLoading(true)
    try {
      const res = await fetch(`/api/pm/licenses-week?offset=${next}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const payload = (await res.json()) as LicensesWeekPayload
      if (!Array.isArray(payload.days)) throw new Error("bad shape")
      // El server recorta el offset al rango sano: se adopta el EFECTIVO que responde.
      setDays(payload.days)
      setOffset(payload.offset)
      setError(null)
    } catch {
      setError("No se pudo cargar esa semana.")
    } finally {
      setLoading(false)
    }
  }

  return (
    <BlockCard
      title="Licencias de la semana"
      subtitle="Lunes a viernes — licencias oficiales PeopleForce, todas las células"
    >
      <div className="mb-2 flex items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="size-7 shrink-0"
          aria-label="Semana anterior"
          disabled={loading || offset <= OFFSET_MIN}
          onClick={() => void goTo(offset - 1)}
        >
          <ChevronLeftIcon className="size-4" aria-hidden />
        </Button>
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={offset}
            className="inline-flex min-w-28 items-center justify-center gap-1.5 text-sm font-semibold tabular-nums text-foreground"
            aria-live="polite"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
          >
            {licensesWeekRangeLabel(days)}
            {loading ? (
              <Loader2Icon
                className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none text-muted-foreground"
                aria-hidden
              />
            ) : null}
          </motion.span>
        </AnimatePresence>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="size-7 shrink-0"
          aria-label="Semana siguiente"
          disabled={loading || offset >= OFFSET_MAX}
          onClick={() => void goTo(offset + 1)}
        >
          <ChevronRightIcon className="size-4" aria-hidden />
        </Button>
        {offset !== 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto h-7 rounded-full px-2.5 text-xs"
            disabled={loading}
            onClick={() => void goTo(0)}
          >
            Esta semana
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="mb-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={offset}
          initial={{ opacity: 0, x: reduceMotion ? 0 : 20 * direction }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: reduceMotion ? 0 : -20 * direction }}
          transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
        >
          {total === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {offset === 0 ? "Sin licencias oficiales esta semana." : "Sin licencias oficiales esa semana."}
            </p>
          ) : (
            <ul className="divide-y divide-foreground/5">
              {days.map((day) => (
                <li key={day.date} className="flex items-start gap-3 py-2">
                  <div
                    className={
                      day.isToday
                        ? "flex w-11 shrink-0 flex-col items-center rounded-lg bg-primary px-1.5 py-1 text-primary-foreground"
                        : "flex w-11 shrink-0 flex-col items-center rounded-lg bg-foreground/5 px-1.5 py-1"
                    }
                  >
                    <span className="text-[10px] font-semibold tracking-wide uppercase opacity-80">
                      {day.weekdayLabel}
                    </span>
                    <span className="text-sm font-bold tabular-nums">{day.date.slice(8)}</span>
                  </div>
                  <div className="min-w-0 flex-1">
                    {day.leaves.length === 0 ? (
                      <p className="py-1 text-sm text-muted-foreground">—</p>
                    ) : (
                      <ul className="space-y-1.5">
                        {day.leaves.map((leave) => (
                          <li
                            key={`${day.date}-${leave.personName}-${leave.leaveType}`}
                            className="min-w-0"
                          >
                            <p
                              className="truncate text-sm font-medium text-foreground"
                              title={leave.personName}
                            >
                              {leave.personName}
                            </p>
                            <p
                              className="mt-0.5 truncate text-xs text-muted-foreground"
                              title={leave.celula ? `${leave.leaveType} · ${leave.celula}` : leave.leaveType}
                            >
                              {leave.leaveType}
                              {leave.celula ? ` · ${leave.celula}` : ""}
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </motion.div>
      </AnimatePresence>
    </BlockCard>
  )
}
