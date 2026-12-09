"use client"

import { usePathname } from "next/navigation"
import { MisTareasNav } from "@/components/feature/mis-tareas-nav"
import { ChristmasLights } from "@/components/feature/christmas/christmas-lights"
import { ChristmasTreeWidget } from "@/components/feature/christmas/christmas-tree-widget"
import { PersonTreeGifts } from "@/components/feature/christmas/person-tree-gifts"
import { SantaHat } from "@/components/feature/christmas/santa-hat"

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
  const isRunner = pathname === "/mis-tareas/kelrun"

  if (isWordle || isRunner) {
    // Vista única: sin header/sidebar/footer de mis-tareas, juego a pantalla completa.
    return <>{children}</>
  }

  return (
    <div className="relative isolate flex min-h-screen flex-col bg-background">
      <ChristmasTreeWidget />
      <PersonTreeGifts />
      <header className="sticky top-0 z-40 bg-background">
        <div className="mx-auto flex h-[72px] w-full max-w-6xl items-center justify-between px-4 sm:px-6">
          <h1 className="text-base font-semibold tracking-tight text-foreground sm:text-lg">
            {greeting()}
            <span className="text-muted-foreground">, {displayName.split(" ").slice(0, 2).join(" ")}</span>
          </h1>
          <div className="flex items-center gap-2">
            <div className="relative">
              {avatar}
              <SantaHat className="absolute -top-4 left-1/5 h-7 w-auto -translate-x-1/2 drop-shadow-[0_2px_3px_rgba(0,0,0,0.45)]" />
            </div>
            {signOut}
          </div>
        </div>
      </header>

      {/* Garland strip in normal flow: hangs under the navbar and scrolls away
          with the page. Only the horizontal overflow is clipped; the bulb glow
          must fade naturally instead of being cut by the strip edge. */}
      <div className="relative -mt-px h-10 overflow-x-clip">
        <ChristmasLights className="absolute inset-x-0 top-0 h-9" />
      </div>

      <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-10 px-4 pt-4 pb-8 sm:px-6 md:flex-row">
        <aside className="shrink-0 md:w-52">
          <MisTareasNav showWordle={showWordle} showManualLoad={showManualLoad} />
        </aside>
        <main className="min-w-0 flex-1 md:pl-4">{children}</main>
      </div>

      <footer className="py-4">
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
