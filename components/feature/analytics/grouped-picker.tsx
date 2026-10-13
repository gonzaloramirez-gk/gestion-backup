"use client"

/**
 * Selector genérico con buscador (/analytics): pill-trigger con la opción
 * activa + popover con búsqueda en vivo (normalizada sin tildes) agrupada.
 * Cada fila es un Link server-first que preserva el resto de los params —
 * sin estado de filtro local, sin llenar la pantalla de pills.
 */
import { useMemo, useState } from "react"
import Link from "next/link"
import { CheckIcon, ChevronDownIcon } from "lucide-react"

import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { normalizeInitiativeName } from "@/lib/domain/seguimiento"

export type GroupedPickerOption = {
  key: string
  name: string
  /** Grupo visible (p. ej. "Planillas", "Plataforma", "Células", "Usuarios"). */
  group: string
  href: string
}

export function GroupedPicker({
  options,
  selectedKey,
  placeholder = "Elegir…",
  ariaLabel = "Elegir opción",
  maxWidthClass = "max-w-[340px]",
}: {
  options: GroupedPickerOption[]
  selectedKey: string | null
  placeholder?: string
  ariaLabel?: string
  maxWidthClass?: string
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
  const groups = useMemo(() => {
    const byGroup = new Map<string, GroupedPickerOption[]>()
    for (const option of filtered) {
      const list = byGroup.get(option.group)
      if (list) list.push(option)
      else byGroup.set(option.group, [option])
    }
    return [...byGroup.entries()]
  }, [filtered])

  const rowClass = "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-muted"

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={`inline-flex ${maxWidthClass} items-center gap-2 rounded-full bg-foreground/5 px-3 py-1.5 text-sm font-medium transition-colors hover:bg-foreground/10`}
        aria-label={ariaLabel}
      >
        <span className="truncate">{selected?.name ?? placeholder}</span>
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
          placeholder="Buscar…"
          aria-label="Buscar"
          className="h-8"
        />
        <div className="max-h-[340px] overflow-y-auto pt-1">
          {groups.map(([group, groupOptions]) => (
            <div key={group}>
              <p className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                {group} ({groupOptions.length})
              </p>
              {groupOptions.map((option) => (
                <Link key={option.key} href={option.href} className={rowClass} onClick={() => setOpen(false)}>
                  {option.key === selectedKey ? (
                    <CheckIcon className="size-4 shrink-0" aria-hidden />
                  ) : (
                    <span className="size-4 shrink-0" aria-hidden />
                  )}
                  <span className="truncate">{option.name}</span>
                </Link>
              ))}
            </div>
          ))}
          {filtered.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">Sin resultados</p>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}
