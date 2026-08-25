"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { motion } from "motion/react"
import type { LucideIcon } from "lucide-react"
import {
  BarChart3Icon,
  CalendarDaysIcon,
  CheckSquareIcon,
  FingerprintIcon,
  LayoutDashboardIcon,
  LayoutGridIcon,
  ListChecksIcon,
  LogOutIcon,
  MessageSquareTextIcon,
  TargetIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react"

import { cn } from "@/lib/utils"
import { signOutAction } from "@/lib/actions/auth"
import { Button } from "@/components/ui/button"
import { NotificationBell } from "@/components/feature/notifications-bell"
import type { UserRole } from "@/lib/domain"

const NAV_ITEMS = [
  { href: "/", label: "Panel", icon: LayoutDashboardIcon, exact: true },
  { href: "/daily-tasks", label: "Tareas diarias", icon: ListChecksIcon },
  { href: "/asistencias", label: "Asistencias", icon: FingerprintIcon },
  { href: "/tasks", label: "Iniciativas", icon: CheckSquareIcon },
  { href: "/members", label: "Miembros", icon: UsersIcon },
  { href: "/tracking", label: "Seguimiento", icon: MessageSquareTextIcon },
  { href: "/boards", label: "Pizarras", icon: LayoutGridIcon },
  { href: "/calendar", label: "Calendario", icon: CalendarDaysIcon },
  { href: "/analytics", label: "Analíticas", icon: BarChart3Icon },
  { href: "/goals", label: "Objetivos", icon: TargetIcon },
] as const

/** The PM account has a single purpose: read every supervisor's team. */
const PM_NAV_ITEMS = [
  { href: "/pm", label: "Supervisores", icon: UsersIcon, exact: true },
  { href: "/tasks", label: "Iniciativas", icon: CheckSquareIcon },
  { href: "/daily-tasks", label: "Tareas diarias", icon: ListChecksIcon },
] as const

function isActive(pathname: string, href: string, exact?: boolean) {
  return exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`)
}

/** Link animable para el raíl PM (micro-interacción al presionar). */
const MotionLink = motion.create(Link)

/**
 * Ítem del raíl PM estilo Apple: tipografía refinada, pill translúcido que
 * se desliza al ítem activo (motion layoutId) y foco teclado con la MISMA
 * respuesta visual que hover (accesible).
 */
function PmNavItem({
  item,
  active,
}: {
  item: { href: string; label: string; icon: LucideIcon }
  active: boolean
}) {
  return (
    <MotionLink
      href={item.href}
      aria-label={item.label}
      aria-current={active ? "page" : undefined}
      title={item.label}
      whileTap={{ scale: 0.95 }}
      className={cn(
        "relative isolate flex shrink-0 items-center gap-2 rounded-full px-3.5 py-2",
        "text-sm font-medium tracking-tight outline-none",
        "transition-colors duration-200",
        // Hover y foco comparten la MISMA micro-interacción (spec R-navbar).
        "hover:bg-foreground/5 hover:text-foreground",
        "focus-visible:bg-foreground/5 focus-visible:text-foreground",
        active ? "text-foreground" : "text-muted-foreground",
      )}
    >
      {active ? (
        <motion.span
          layoutId="pm-nav-active-pill"
          className="absolute inset-0 -z-10 rounded-full bg-foreground/8 shadow-sm shadow-foreground/5 ring-1 ring-foreground/10"
          transition={{ type: "spring", stiffness: 420, damping: 34 }}
        />
      ) : null}
      <item.icon className="size-4" aria-hidden="true" />
      <span className="hidden md:inline">{item.label}</span>
    </MotionLink>
  )
}

/**
 * Barra de navegación estilo iOS (pill flotante con glassmorphism).
 *
 * Raíl más ALTO (no más ancho): labels visibles desde lg. Debajo de lg el
 * raíl es compacto (solo iconos). La cuenta PM usa su propio raíl Apple
 * con indicador activo animado; los demás roles mantienen el clásico.
 */
export function AppNav({ username, role }: { username: string; role: UserRole }) {
  const pathname = usePathname()
  const items = role === "pm" ? PM_NAV_ITEMS : NAV_ITEMS

  return (
    <header className="sticky top-3 z-40 mx-auto w-full max-w-7xl px-3 sm:px-4">
      <nav
        aria-label="Navegación principal"
        className="flex items-center gap-0.5 rounded-2xl border border-foreground/10 bg-background/70 px-2 py-2.5 shadow-lg shadow-foreground/5 backdrop-blur-xl sm:gap-1 sm:px-3 sm:py-3"
      >
        <div
          className={cn(
            "flex min-w-0 flex-1 items-center gap-0.5 sm:gap-1",
            // PM: los pocos items centrados en el pill.
            role === "pm" ? "justify-center gap-1 sm:gap-1.5" : "justify-start",
          )}
        >
          {items.map((item) => {
            const active = isActive(pathname, item.href, "exact" in item && item.exact)
            if (role === "pm") {
              return <PmNavItem key={item.href} item={item} active={active} />
            }
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-label={item.label}
                aria-current={active ? "page" : undefined}
                title={item.label}
                className={cn(
                  "flex shrink-0 items-center gap-1.5 rounded-full px-2 py-2 text-sm font-medium text-muted-foreground transition-all duration-200 hover:bg-foreground/5 hover:text-foreground active:scale-95 md:px-2.5",
                  active &&
                    "bg-foreground text-background shadow-sm hover:bg-foreground hover:text-background",
                )}
              >
                <item.icon className="size-4" aria-hidden="true" />
                <span className="hidden md:inline">{item.label}</span>
              </Link>
            )
          })}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1.5">
          <span className="mx-0.5 hidden h-4 w-px bg-foreground/10 sm:block" aria-hidden />
          <NotificationBell />
          <Link
            href="/profile"
            aria-label={`Perfil de ${username}`}
            title={username}
            className="inline-flex items-center rounded-full p-1 transition-colors hover:bg-foreground/5"
          >
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground/10 text-foreground">
              <UserIcon className="size-3.5" aria-hidden="true" />
            </span>
          </Link>
          <form action={signOutAction}>
            <Button
              type="submit"
              variant="ghost"
              size="icon"
              aria-label="Cerrar sesión"
              className="size-8 rounded-full"
            >
              <LogOutIcon className="size-4" />
            </Button>
          </form>
        </div>
      </nav>
    </header>
  )
}
