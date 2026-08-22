"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import {
  BarChart3Icon,
  CalendarDaysIcon,
  CheckSquareIcon,
  FingerprintIcon,
  LayoutDashboardIcon,
  LayoutGridIcon,
  ListChecksIcon,
  LogOutIcon,
  LuggageIcon,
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
  { href: "/vacations", label: "Vacaciones", icon: LuggageIcon },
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

/**
 * Barra de navegación estilo iOS (pill flotante con glassmorphism).
 *
 * Raíl más ALTO (no más ancho) para que los 9 items con labels entren en
 * max-w-6xl: labels visibles desde lg. Debajo de lg el raíl es compacto
 * (solo iconos) y el scroll horizontal queda como fallback extremo.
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
            role === "pm" ? "justify-center" : "justify-start",
          )}
        >
          {items.map((item) => {
            const active = isActive(pathname, item.href, "exact" in item && item.exact)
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
