"use client"

import { usePathname } from "next/navigation"
import { MisTareasNav } from "@/components/feature/mis-tareas-nav"

export function MisTareasChrome({
  displayName,
  avatar,
  signOut,
  showWordle = false,
  showManualLoad = false,
  children,
}: {
  displayName: string
  avatar: React.ReactNode
  signOut: React.ReactNode
  showWordle?: boolean
  showManualLoad?: boolean
  children: React.ReactNode
}) {
  const pathname = usePathname()
  const isWordle = pathname === "/mis-tareas/wordle" || pathname.startsWith("/mis-tareas/wordle/")

  if (isWordle) {
    // Vista única: sin header/sidebar/footer de mis-tareas, juego a pantalla completa idéntico al clon.
    return <>{children}</>
  }

  return (
    // No bg-background here on purpose: the body already paints the theme
    // background, and an opaque wrapper would hide the productivity aura that
    // lives behind the content (fixed, z-0). This shell only owns layout + the
    // z-10 layer that keeps text above that aura.
    <div className="relative z-10 flex min-h-screen flex-col">
      <header className="sticky top-0 z-40 border-b border-foreground/5 bg-background/80 backdrop-blur-xl">
        <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between px-4 sm:px-6">
          <h1 className="text-base font-semibold tracking-tight text-foreground sm:text-lg">
            {greeting()}
            <span className="text-muted-foreground">, {displayName.split(" ").slice(0, 2).join(" ")}</span>
          </h1>
          <div className="flex items-center gap-2">
            {avatar}
            {signOut}
          </div>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-10 px-4 py-8 sm:px-6 md:flex-row">
        <aside className="shrink-0 md:w-52">
          <MisTareasNav showWordle={showWordle} showManualLoad={showManualLoad} />
        </aside>
        <main className="min-w-0 flex-1 md:pl-4">{children}</main>
      </div>

      <footer className="border-t border-foreground/5 py-4">
        <p className="text-center text-xs text-muted-foreground">Grupo Kelsoft · Proyecto Matcheador</p>
      </footer>
    </div>
  )
}

function greeting(): string {
  const h = Number(
    new Intl.DateTimeFormat("es-AR", { hour: "numeric", hour12: false, timeZone: "America/Argentina/Buenos_Aires" }).format(new Date()),
  )
  if (h < 12) return "Buenos días"
  if (h < 19) return "Buenas tardes"
  return "Buenas noches"
}
