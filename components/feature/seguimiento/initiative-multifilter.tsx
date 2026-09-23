"use client"

/**
 * Vista rápida de iniciativas (/seguimiento y /pm/seguimiento) — favoritos
 * per-user + filtrado single-select (2026-09-23, corrige la unión 2026-09-23:
 * el filtro NUNCA concatena iniciativas en la vista).
 *
 * - Fila de pills: SOLO los favoritos visibles del usuario (en su orden) con
 *   las mismas clases/tokens que `InitiativePills` (dark-mode gratis, sin
 *   rediseño) + una pill `+ N más ▾` (N = total del catálogo − visibles,
 *   `hiddenInitiativeCount` pura y testeada). Cada pill es un Link
 *   `?schema=` con UN solo valor: clic en M6 muestra solo M6 (single-select
 *   como siempre, server-first, prefetch automático del Link).
 * - Popover (shadcn Popover + Input): administra QUÉ pills se ven, NO filtra.
 *   Buscador "Buscar iniciativa…" con filtro en vivo (normalizado sin
 *   tildes), sección "Vista rápida (N)" (las del conjunto, con check) y
 *   sección "Otras iniciativas (N)" (el resto); cada fila agrega/quita del
 *   conjunto visible SIN navegar ni cambiar el filtro actual; cierra con
 *   click afuera o Esc (nativo del Popover), el toggle NO cierra para
 *   encadenar cambios.
 * - Persistencia: guardado con debounce (800 ms) y solo-si-cambió vía
 *   `saveSeguimientoPrefsAction` (1 write por cambio — presupuesto Turso). El
 *   load NUNCA guarda: un deep-link explícito no pisa las prefs.
 * - Nunca vacío por diseño: si el usuario quita la última (conjunto vacío),
 *   la fila muestra TODAS sin guardar el vacío (las prefs conservan el último
 *   conjunto no vacío y el reload lo restaura). Por eso NO hay "Limpiar todo":
 *   vaciar de golpe caería en ese fallback y confundiría (quitar es un tap
 *   por fila de todos modos).
 * - Selección fuera de favoritos: si el ?schema= explícito resuelve a una
 *   iniciativa que NO está en la vista rápida, igual se muestra su dato y se
 *   renderiza como pill extra seleccionada (sin persistir: es solo el deep-link
 *   en curso, la próxima navegación la conserva mientras siga explícito).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { CheckIcon, ChevronDownIcon } from "lucide-react"
import { toast } from "sonner"

import { cn } from "@/lib/utils"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Input } from "@/components/ui/input"
import {
  hiddenInitiativeCount,
  normalizeInitiativeName,
  resolveVisibleKeys,
  toggleVisibleKey,
} from "@/lib/domain/seguimiento"
import type { InitiativePillGroup } from "./initiative-pills"

/** Debounce del guardado de prefs (ms) — escribe solo-si-cambió. */
const SAVE_DEBOUNCE_MS = 800

/**
 * Fila del popover (componente separado para que el compilador analice el
 * onToggle sin el flujo de refs del padre: acá solo viajan strings).
 */
function InitiativeOptionRow({
  entry,
  selected,
  onToggle,
}: {
  entry: FlatEntry
  selected: boolean
  onToggle: (key: string) => void
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={() => onToggle(entry.key)}
      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted"
    >
      <span className="flex min-w-0 items-center gap-2">
        {selected ? (
          <CheckIcon className="size-4 shrink-0" aria-hidden />
        ) : (
          <span className="size-4 shrink-0" aria-hidden />
        )}
        <span className="truncate">{entry.name}</span>
      </span>
      <span className="shrink-0 text-[11px] text-muted-foreground">{entry.group}</span>
    </button>
  )
}

type FlatEntry = {
  key: string
  name: string
  group: string
  filterValue: string
  href: string
}

function filterValueOf(entry: { key: string; href: string; filterValue?: string }): string {
  if (entry.filterValue && entry.filterValue.trim()) return entry.filterValue.trim()
  try {
    const value = new URL(entry.href, "http://local").searchParams.get("schema")?.trim()
    if (value) return value
  } catch {
    // href relativo atípico: se usa la key como fallback.
  }
  return entry.key
}

function valuesOf(keys: ReadonlyArray<string>, byKey: ReadonlyMap<string, FlatEntry>): string[] {
  return keys.map((k) => byKey.get(k)?.filterValue ?? k)
}

export function InitiativeMultiFilter({
  groups,
  visibleKeys,
  selectedKey,
}: {
  groups: InitiativePillGroup[]
  /** Keys de la vista rápida en orden del usuario (prefs o catálogo completo). */
  visibleKeys: string[]
  /** Key seleccionada (?schema= resuelto); null solo en empty (sin pills). */
  selectedKey: string | null
}) {
  const [query, setQuery] = useState("")
  // Optimista local para toggles rápidos: sigue al prop cuando el server se
  // pone al día (ajuste durante el render — patrón endorsed de React para
  // derivar estado de props sin efectos en cascada).
  const propSig = visibleKeys.join("\n")
  const [localVisible, setLocalVisible] = useState<string[] | null>(null)
  const [lastPropSig, setLastPropSig] = useState(propSig)
  if (propSig !== lastPropSig) {
    setLastPropSig(propSig)
    setLocalVisible(null)
  }
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastSaved = useRef<string | null>(null)

  const flat = useMemo<FlatEntry[]>(() => {
    const out: FlatEntry[] = []
    for (const group of groups) {
      for (const entry of group.entries) {
        out.push({
          key: entry.key,
          name: entry.name,
          group: group.label,
          filterValue: filterValueOf(entry),
          href: entry.href,
        })
      }
    }
    return out
  }, [groups])

  const known = useMemo(() => new Set(flat.map((e) => e.key)), [flat])
  const byKey = useMemo(() => new Map(flat.map((e) => [e.key, e])), [flat])

  // Conjunto visible efectivo: orden del usuario, solo keys conocidas (las
  // stale las dropeó el server; este filtro es defensa para el optimista
  // local).
  const visibleSet = useMemo(() => {
    const source = localVisible ?? visibleKeys
    return resolveVisibleKeys(source, known)
  }, [localVisible, visibleKeys, known])

  // Fallback nunca-vacío: conjunto vacío (usuario quitó todo) = mostrar TODAS
  // sin persistir (las prefs conservan el último conjunto no vacío).
  const displayKeys = visibleSet.length > 0 ? visibleSet : flat.map((e) => e.key)
  const hiddenCount = hiddenInitiativeCount(flat.length, displayKeys.length)

  // Selección fuera de favoritos: se renderiza como pill extra seleccionada
  // (dato igual visible, sin persistir el deep-link en las prefs).
  const selectedEntry = selectedKey ? byKey.get(selectedKey) : undefined
  const showExtraSelected = Boolean(selectedEntry && !displayKeys.includes(selectedEntry.key))

  // Sello de lo ya guardado: el valor inicial (server = prefs o default).
  useEffect(() => {
    if (lastSaved.current === null) {
      lastSaved.current = JSON.stringify(valuesOf(resolveVisibleKeys(visibleKeys, known), byKey))
    }
  }, [visibleKeys, byKey, known])

  useEffect(() => {
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current)
    }
  }, [])

  const scheduleSave = useCallback(
    (nextKeys: string[]) => {
      const values = valuesOf(nextKeys, byKey)
      // Vacío = fallback de display, nunca se persiste.
      if (values.length === 0) return
      const sig = JSON.stringify(values)
      if (sig === lastSaved.current) return
      if (saveTimer.current) clearTimeout(saveTimer.current)
      saveTimer.current = setTimeout(() => {
        lastSaved.current = sig
        void (async () => {
          try {
            const { saveSeguimientoPrefsAction } = await import("@/lib/actions/seguimiento-prefs")
            const result = await saveSeguimientoPrefsAction(values)
            if (!result.ok) toast.error(result.error)
          } catch {
            lastSaved.current = null
            toast.error("No se pudo guardar la vista rápida.")
          }
        })()
      }, SAVE_DEBOUNCE_MS)
    },
    [byKey],
  )

  const toggle = useCallback(
    (key: string) => {
      const next = toggleVisibleKey(visibleSet, key)
      setLocalVisible(next)
      scheduleSave(next)
    },
    [visibleSet, scheduleSave],
  )

  const normalizedQuery = normalizeInitiativeName(query)
  const matchesQuery = (name: string): boolean => {
    if (normalizedQuery === "") return true
    return normalizeInitiativeName(name).includes(normalizedQuery)
  }
  const quickRows = visibleSet
    .map((k) => byKey.get(k))
    .filter((e): e is FlatEntry => e !== undefined && matchesQuery(e.name))
  const otherRows = flat.filter((e) => !visibleSet.includes(e.key) && matchesQuery(e.name))

  const pillClass = (isSelected: boolean): string =>
    cn(
      "block rounded-full px-3 py-1 text-sm transition-colors",
      isSelected
        ? "bg-foreground font-medium text-background"
        : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10",
    )

  return (
    <div>
      <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        Iniciativas
      </p>
      <div className="flex flex-wrap items-center gap-1.5" aria-label="Vista rápida de iniciativas">
        {showExtraSelected && selectedEntry ? (
          <Link
            key={selectedEntry.key}
            href={selectedEntry.href}
            aria-current="true"
            title={`${selectedEntry.name} (fuera de tu vista rápida)`}
            className={pillClass(true)}
          >
            {selectedEntry.name}
          </Link>
        ) : null}
        {displayKeys.map((key) => {
          const entry = byKey.get(key)
          if (!entry) return null
          const isSelected = key === selectedKey
          return (
            <Link
              key={key}
              href={entry.href}
              aria-current={isSelected ? "true" : undefined}
              title={entry.name}
              className={pillClass(isSelected)}
            >
              {entry.name}
            </Link>
          )
        })}
        <Popover>
          <PopoverTrigger
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-3 py-1 text-sm transition-colors",
              "bg-foreground/5 text-muted-foreground hover:bg-foreground/10",
            )}
            aria-label={
              hiddenCount > 0
                ? `Mostrar ${hiddenCount} iniciativas más`
                : "Mostrar iniciativas"
            }
          >
            {hiddenCount > 0 ? `+ ${hiddenCount} más` : "Ver iniciativas"}
            <ChevronDownIcon className="size-3.5 opacity-60" aria-hidden />
          </PopoverTrigger>
          <PopoverContent align="start" className="w-72 p-2">
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Buscar iniciativa…"
              aria-label="Buscar iniciativa"
              className="h-8"
            />
            <div className="max-h-[320px] overflow-y-auto">
              <p className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                Vista rápida ({visibleSet.length})
              </p>
              {quickRows.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">Sin resultados</p>
              ) : (
                quickRows.map((entry) => (
                  <InitiativeOptionRow key={entry.key} entry={entry} selected onToggle={toggle} />
                ))
              )}
              <p className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                Otras iniciativas ({flat.length - visibleSet.length})
              </p>
              {otherRows.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">Sin resultados</p>
              ) : (
                otherRows.map((entry) => (
                  <InitiativeOptionRow key={entry.key} entry={entry} selected={false} onToggle={toggle} />
                ))
              )}
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </div>
  )
}
