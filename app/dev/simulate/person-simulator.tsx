"use client"

import { useMemo, useState } from "react"
import { SearchIcon, UserRoundIcon } from "lucide-react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

export type SimulablePerson = {
  id: string
  name: string
  email: string | null
}

export function PersonSimulator({ people }: { people: SimulablePerson[] }) {
  const [query, setQuery] = useState("")

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return people
    return people.filter(
      (person) =>
        person.name.toLowerCase().includes(q) || (person.email ?? "").toLowerCase().includes(q),
    )
  }, [people, query])

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-lg flex-col justify-center gap-4 px-4 py-8">
      <AppleCard className="gap-5">
        <AppleCardHeader className="flex-col items-start gap-1">
          <AppleCardTitle className="text-xl">Simular persona</AppleCardTitle>
          <AppleCardDescription>
            Elegí una persona para entrar a Mis tareas como ella, sin Google. Herramienta de
            desarrollo — no disponible en producción.
          </AppleCardDescription>
        </AppleCardHeader>

        <div className="relative">
          <SearchIcon
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Buscar por nombre o email…"
            className="pl-9"
            autoFocus
          />
        </div>

        <p className="text-xs text-muted-foreground">
          {filtered.length} persona{filtered.length === 1 ? "" : "s"}
        </p>
      </AppleCard>

      <div className="flex flex-col gap-2">
        {filtered.map((person) => (
          <Button
            key={person.id}
            render={<a href={`/api/auth/dev/login?person=${encodeURIComponent(person.id)}`} />}
            nativeButton={false}
            variant="outline"
            className="h-auto justify-start gap-3 px-4 py-3"
          >
            <UserRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="flex flex-col items-start gap-0.5">
              <span className="text-sm font-medium">{person.name}</span>
              {person.email ? (
                <span className="text-xs text-muted-foreground">{person.email}</span>
              ) : null}
            </span>
          </Button>
        ))}
        {filtered.length === 0 ? (
          <p className="rounded-xl bg-muted px-4 py-6 text-center text-sm text-muted-foreground">
            No hay personas que coincidan con «{query}».
          </p>
        ) : null}
      </div>
    </main>
  )
}
