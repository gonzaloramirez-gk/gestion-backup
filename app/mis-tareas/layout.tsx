import Link from "next/link"
import { CalendarDaysIcon, LogOutIcon, LuggageIcon, SunIcon } from "lucide-react"

import { getPersonSession } from "@/lib/auth"
import { getPersonById } from "@/lib/db/repos/people"
import { signOutPersonAction } from "@/lib/actions/person"
import { cn } from "@/lib/utils"

/**
 * Person area shell — Apple-sobrio: header with brand + avatar, left
 * sidebar (Tareas del día / Vacaciones / Ausencias / Cerrar sesión) and a
 * footer. The root layout skips the supervisor chrome for person sessions.
 */
export default async function MisTareasLayout({ children }: { children: React.ReactNode }) {
  const session = await getPersonSession()
  // Without a session we're on the login page: render it bare (its own
  // layout already centers the card).
  if (!session) return <>{children}</>

  const person = session.personId ? await getPersonById(session.personId) : undefined
  const avatar = person?.picture ?? null
  const displayName = person?.displayName ?? "Usuario"

  const navItems = [
    { href: "/mis-tareas", label: "Tareas del día", icon: CalendarDaysIcon, active: true },
    { href: "#", label: "Vacaciones", icon: LuggageIcon, active: false, soon: true },
    { href: "#", label: "Ausencias", icon: SunIcon, active: false, soon: true },
  ]

  return (
    <div className="flex min-h-screen flex-col bg-muted/30">
      {/* Header */}
      <header className="sticky top-0 z-40 border-b border-foreground/5 bg-background/80 backdrop-blur-xl">
        <div className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between px-4 sm:px-6">
          <Link href="/mis-tareas" className="flex items-center gap-2.5">
            <span className="flex size-8 items-center justify-center rounded-xl bg-foreground text-background shadow-sm">
              <CalendarDaysIcon className="size-4" aria-hidden />
            </span>
            <span className="text-sm font-semibold tracking-tight text-foreground">Proyecto Matcheador</span>
          </Link>

          <div className="flex items-center gap-3">
            <span className="hidden text-xs font-medium text-muted-foreground sm:block">{displayName}</span>
            {avatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={avatar} alt="" className="size-8 rounded-full ring-1 ring-foreground/10" referrerPolicy="no-referrer" />
            ) : (
              <span className="flex size-8 items-center justify-center rounded-full bg-foreground/10 text-xs font-semibold text-foreground">
                {displayName.slice(0, 1).toUpperCase()}
              </span>
            )}
          </div>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-4 py-6 sm:px-6 md:flex-row">
        {/* Sidebar */}
        <aside className="shrink-0 md:w-56">
          <nav aria-label="Navegación" className="flex gap-1 overflow-x-auto md:flex-col md:gap-0.5">
            {navItems.map((item) => (
              <Link
                key={item.label}
                href={item.href}
                aria-disabled={item.soon}
                className={cn(
                  "flex shrink-0 items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium transition-colors",
                  item.active
                    ? "bg-foreground text-background shadow-sm"
                    : item.soon
                      ? "cursor-not-allowed text-muted-foreground/50"
                      : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                )}
              >
                <item.icon className="size-4" aria-hidden />
                {item.label}
                {item.soon ? (
                  <span className="ml-auto rounded-full bg-foreground/5 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                    Pronto
                  </span>
                ) : null}
              </Link>
            ))}
          </nav>

          {/* Sign out */}
          <form action={signOutPersonAction} className="mt-2 md:mt-6">
            <button
              type="submit"
              className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
            >
              <LogOutIcon className="size-4" aria-hidden />
              Cerrar sesión
            </button>
          </form>
        </aside>

        {/* Main content */}
        <main className="min-w-0 flex-1">{children}</main>
      </div>

      {/* Footer */}
      <footer className="border-t border-foreground/5 py-4">
        <p className="text-center text-xs text-muted-foreground">Grupo Kelsoft · Proyecto Matcheador</p>
      </footer>
    </div>
  )
}
