"use client"

/**
 * Selector de iniciativa con buscador (/analytics, S2/S8a): pill-trigger con
 * la iniciativa activa + popover con búsqueda en vivo (normalizada sin
 * tildes) y dos grupos (Planillas / Plataforma). Cada fila es un Link
 * server-first (`?task=`/`?schema=`) que preserva el rango y la célula
 * activos — sin estado de filtro local, sin llenar la pantalla de pills.
 */
import { useMemo, useState } from "react"
import Link from "next/link"
import { CheckIcon, ChevronDownIcon } from "lucide-react"

import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { normalizeInitiativeName } from "@/lib/domain/seguimiento"

export type InitiativePickerOption = {
  key: string
  name: string
  group: "Planillas" | "Plataforma"
  href: string
}

export function InitiativePicker({
  options,
  selectedKey,
}: {
  options: InitiativePickerOption[]
  selectedKey: string | null
}) {
  const [query, setQuery] = useState("")
  const [open, setOpen] = useState(false)
  const selected = options.find((option) => option.key === selectedKey)
  const normalized = normalizeInitiativeName(query)
  const filtered = useMemo(
    () =>
      options.filter(
        (option) => normalized === "" || normalizeInitiativeName(option.name).includes(normalized),
      ),
    [options, normalized],
  )
  const planillas = filtered.filter((option) => option.group === "Planillas")
  const plataforma = filtered.filter((option) => option.group === "Plataforma")

  const rowClass = "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-muted"

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className="inline-flex max-w-[340px] items-center gap-2 rounded-full bg-foreground/5 px-3 py-1.5 text-sm font-medium transition-colors hover:bg-foreground/10"
        aria-label="Elegir iniciativa"
      >
        <span className="truncate">{selected?.name ?? "Elegir iniciativa"}</span>
        {selected ? (
          <span className="shrink-0 text-[11px] font-normal text-muted-foreground">{selected.group}</span>
        ) : null}
        <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" aria-hidden />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-2">
        <Input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Buscar iniciativa…"
          aria-label="Buscar iniciativa"
          className="h-8"
        />
        <div className="max-h-[340px] overflow-y-auto pt-1">
          {planillas.length > 0 ? (
            <>
              <p className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                Planillas ({planillas.length})
              </p>
              {planillas.map((option) => (
                <Link key={option.key} href={option.href} className={rowClass} onClick={() => setOpen(false)}>
                  {option.key === selectedKey ? (
                    <CheckIcon className="size-4 shrink-0" aria-hidden />
                  ) : (
                    <span className="size-4 shrink-0" aria-hidden />
                  )}
                  <span className="truncate">{option.name}</span>
                </Link>
              ))}
            </>
          ) : null}
          {plataforma.length > 0 ? (
            <>
              <p className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                Plataforma ({plataforma.length})
              </p>
              {plataforma.map((option) => (
                <Link key={option.key} href={option.href} className={rowClass} onClick={() => setOpen(false)}>
                  {option.key === selectedKey ? (
                    <CheckIcon className="size-4 shrink-0" aria-hidden />
                  ) : (
                    <span className="size-4 shrink-0" aria-hidden />
                  )}
                  <span className="truncate">{option.name}</span>
                </Link>
              ))}
            </>
          ) : null}
          {filtered.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">Sin resultados</p>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}
