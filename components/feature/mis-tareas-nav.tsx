"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { CalendarDaysIcon, ClipboardListIcon, LuggageIcon, PuzzleIcon, ShieldCheckIcon, SunIcon } from "lucide-react"
import type { LucideIcon } from "lucide-react"

import { cn } from "@/lib/utils"

type NavItem = {
  href: string
  label: string
  icon: LucideIcon
  soon?: boolean
}

/**
 * La lista de ítems vive ACÁ, no se pasa desde el server: los íconos de
 * lucide son forwardRef components (objetos con $$typeof + render) y no se
 * pueden serializar a través de la frontera Server→Client.
 */
const NAV_ITEMS: NavItem[] = [
  { href: "/mis-tareas", label: "Tareas del día", icon: CalendarDaysIcon },
  { href: "/mis-tareas/carga-manual", label: "Carga manual", icon: ClipboardListIcon },
  { href: "/mis-tareas/captchas", label: "Captchas", icon: ShieldCheckIcon },
  { href: "/mis-tareas/wordle", label: "Wordle", icon: PuzzleIcon },
  { href: "/mis-tareas/runner", label: "Runner", icon: CalendarDaysIcon },
  { href: "/mis-tareas/vacaciones", label: "Vacaciones", icon: LuggageIcon },
  { href: "#", label: "Ausencias", icon: SunIcon, soon: true },
]

/**
 * ¿Este item es la sección activa? La raíz "/mis-tareas" solo matchea por
 * igualdad exacta — si matcheara por prefijo, "/mis-tareas/vacaciones"
 * pintaría LAS DOS secciones como activas.
 */
function isActive(pathname: string, item: NavItem): boolean {
  if (item.soon) return false
  return pathname === item.href || (item.href !== "/mis-tareas" && pathname.startsWith(`${item.href}/`))
}

/**
 * Visibilidad server-decided de los ítems que no son para todos:
 *   - `showWordle` depende de la flag WORDLE_SUPERVISORS_ONLY (con el modo
 *     solo-supervisores el ítem no se renderiza para empleados).
 *   - `showManualLoad` depende de tener perfil en `manual_load_profiles`:
 *     ocultarlo es cosmético, el gate real es el `notFound()` de la página y
 *     el re-chequeo de la server action.
 */
export function MisTareasNav({
  showWordle = false,
  showManualLoad = false,
}: {
  showWordle?: boolean
  showManualLoad?: boolean
}) {
  const pathname = usePathname()
  const items = NAV_ITEMS.filter((item) => {
    if (item.href === "/mis-tareas/wordle") return showWordle
    if (item.href === "/mis-tareas/carga-manual") return showManualLoad
    return true
  })
  return (
    <nav aria-label="Navegación" className="flex gap-1 overflow-x-auto md:flex-col md:gap-1">
      {items.map((item) => {
        const active = isActive(pathname, item)
        return (
          <Link
            key={item.label}
            href={item.href}
            // Sin prefetch: cada link visible dispara una invocación de la
            // función (las páginas son force-dynamic) y las 5 rutas del sidebar
            // se prefetcheaban entre sí en cada visita (auditoría Vercel
            // 2026-10-28: ~25K de 32K invocaciones diarias).
            prefetch={false}
            aria-disabled={item.soon}
            className={cn(
              "flex shrink-0 items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-colors",
              active
                ? "bg-foreground text-background shadow-sm"
                : item.soon
                  ? "cursor-not-allowed text-muted-foreground/50"
                  : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
            )}
          >
            {item.href === "/mis-tareas/runner" ? (
            <img src="/robot_navbar_white.ico" alt="" className="size-4 object-contain" aria-hidden />
          ) : (
            <item.icon className="size-4" aria-hidden />
          )}

            {item.label}
            {item.soon ? (
              <span className="ml-auto rounded-full bg-foreground/5 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                Pronto
              </span>
            ) : null}
          </Link>
        )
      })}
    </nav>
  )
}