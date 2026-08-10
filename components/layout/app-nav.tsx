"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import {
  CalendarDaysIcon,
  CheckSquareIcon,
  FingerprintIcon,
  LayoutDashboardIcon,
  LayoutGridIcon,
  LogOutIcon,
  MessageSquareTextIcon,
  TargetIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react"

import { cn } from "@/lib/utils"
import { signOutAction } from "@/lib/actions/auth"
import { Button } from "@/components/ui/button"
import type { UserRole } from "@/lib/domain"

const NAV_ITEMS = [
  { href: "/", label: "Panel", icon: LayoutDashboardIcon, exact: true },
  { href: "/members", label: "Miembros", icon: UsersIcon },
  { href: "/asistencias", label: "Asistencias", icon: FingerprintIcon },
  { href: "/tracking", label: "Seguimiento", icon: MessageSquareTextIcon },
  { href: "/boards", label: "Pizarras", icon: LayoutGridIcon },
  { href: "/tasks", label: "Tareas", icon: CheckSquareIcon },
  { href: "/goals", label: "Objetivos", icon: TargetIcon },
  { href: "/calendar", label: "Calendario", icon: CalendarDaysIcon },
] as const

/** The PM account has a single purpose: read every supervisor's team. */
const PM_NAV_ITEMS = [
  { href: "/pm", label: "Supervisores", icon: UsersIcon, exact: true },
] as const

function isActive(pathname: string, href: string, exact?: boolean) {
  return exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`)
}

/**
 * Barra de navegación estilo iOS (pill flotante con glassmorphism).
 *
 * Los 8 items SIEMPRE se ven: iconos en toda resolución y labels desde xl,
 * donde el contenedor (max-w-6xl) tiene ancho real para los textos largos
 * en español. Debajo de xl el raíl es compacto y entra sin scroll hasta
 * ~375px; el scroll solo existe como fallback extremo.
 */
export function AppNav({ username, role }: { username: string; role: UserRole }) {
  const pathname = usePathname()
  const items = role === "pm" ? PM_NAV_ITEMS : NAV_ITEMS

  return (
    <header className="sticky top-3 z-40 mx-auto w-full max-w-6xl px-3 sm:px-4">
      <nav
        aria-label="Navegación principal"
        className="flex items-center gap-0.5 overflow-x-auto rounded-2xl border border-foreground/10 bg-background/70 py-1.5 pr-1.5 shadow-lg shadow-foreground/5 backdrop-blur-xl [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:gap-1 sm:py-2 sm:pr-2"
      >
        <Link
          href="/"
          aria-label="Inicio"
          className="mr-0.5 flex shrink-0 items-center gap-1.5 sm:mr-2 sm:gap-2"
        >
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-foreground text-background shadow-sm sm:size-8 sm:rounded-xl">
            <LayoutDashboardIcon className="size-4" aria-hidden="true" />
          </span>
          <span className="hidden text-sm font-semibold tracking-tight text-foreground sm:inline">
            Tracker
          </span>
        </Link>

        <div className="flex min-w-0 flex-1 items-center gap-0.5 sm:gap-1">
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
                  "flex shrink-0 items-center gap-1.5 rounded-full px-1.5 py-1.5 text-sm font-medium text-muted-foreground transition-all duration-200 hover:bg-foreground/5 hover:text-foreground active:scale-95 sm:px-2 xl:px-2.5",
                  active &&
                    "bg-foreground text-background shadow-sm hover:bg-foreground hover:text-background",
                )}
              >
                <item.icon className="size-4" aria-hidden="true" />
                <span className="hidden xl:inline">{item.label}</span>
              </Link>
            )
          })}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1.5">
          <span className="mx-0.5 hidden h-4 w-px bg-foreground/10 sm:block" aria-hidden />
          <Link
            href="/profile"
            aria-label={`Perfil de ${username}`}
            title={username}
            className="inline-flex items-center gap-1.5 rounded-full px-1 py-1 transition-colors hover:bg-foreground/5 sm:px-1.5"
          >
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground/10 text-foreground">
              <UserIcon className="size-3.5" aria-hidden="true" />
            </span>
            <span className="hidden max-w-[11rem] truncate text-sm font-medium text-muted-foreground 2xl:inline-block">
              {username}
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
