import Link from "next/link"
import { CalendarDaysIcon, LogOutIcon, LuggageIcon, SunIcon } from "lucide-react"

import { getPersonSession } from "@/lib/auth"
import { getPersonById } from "@/lib/db/repos/people"
import { signOutPersonAction } from "@/lib/actions/person"
import { toArgHour } from "@/lib/domain/date"
import { cn } from "@/lib/utils"

/** "Buenos días / Buenas tardes / Buenas noches" según la hora ART. */
function greeting(): string {
  const hour = toArgHour(new Date())
  if (hour < 12) return "Buenos días"
  if (hour < 19) return "Buenas tardes"
  return "Buenas noches"
}

/**
 * Person area shell — Apple-sobrio, dark first: greeting header with the
 * logged-in person + sign-out, left sidebar with breathing room, footer.
 * The root layout skips the supervisor chrome for person sessions.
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
    <div className="flex min-h-screen flex-col bg-background">
      {/* Header — greeting + user + sign out */}
      <header className="sticky top-0 z-40 border-b border-foreground/5 bg-background/80 backdrop-blur-xl">
        <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between px-4 sm:px-6">
          <h1 className="text-base font-semibold tracking-tight text-foreground sm:text-lg">
            {greeting()}
            <span className="text-muted-foreground">, {displayName.split(" ").slice(0, 2).join(" ")}</span>
          </h1>

          <div className="flex items-center gap-2">
            {avatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={avatar} alt="" className="size-8 rounded-full ring-1 ring-foreground/10" referrerPolicy="no-referrer" />
            ) : (
              <span className="flex size-8 items-center justify-center rounded-full bg-foreground/10 text-xs font-semibold text-foreground">
                {displayName.slice(0, 1).toUpperCase()}
              </span>
            )}
            <form action={signOutPersonAction}>
              <button
                type="submit"
                aria-label="Cerrar sesión"
                className="flex size-8 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
              >
                <LogOutIcon className="size-4" aria-hidden />
              </button>
            </form>
          </div>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-10 px-4 py-8 sm:px-6 md:flex-row">
        {/* Sidebar */}
        <aside className="shrink-0 md:w-52">
          <nav aria-label="Navegación" className="flex gap-1 overflow-x-auto md:flex-col md:gap-1">
            {navItems.map((item) => (
              <Link
                key={item.label}
                href={item.href}
                aria-disabled={item.soon}
                className={cn(
                  "flex shrink-0 items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-colors",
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
        </aside>

        {/* Main content — separated from the sidebar */}
        <main className="min-w-0 flex-1 md:pl-4">{children}</main>
      </div>

      {/* Footer */}
      <footer className="border-t border-foreground/5 py-4">
        <p className="text-center text-xs text-muted-foreground">Grupo Kelsoft · Proyecto Matcheador</p>
      </footer>
    </div>
  )
}
