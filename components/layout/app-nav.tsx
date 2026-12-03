"use client"

import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { motion } from "motion/react"
import type { LucideIcon } from "lucide-react"
import {
  ActivityIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  BarChart3Icon,
  BotIcon,
  CalendarDaysIcon,
  CheckSquareIcon,
  ChevronDownIcon,
  ClockIcon,
  FingerprintIcon,
  Gamepad2Icon,
  LayoutDashboardIcon,
  LayoutGridIcon,
  ListChecksIcon,
  LogOutIcon,
  LuggageIcon,
  MenuIcon,
  MessageSquareTextIcon,
  ShieldCheckIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react"

import { cn } from "@/lib/utils"
import { signOutAction } from "@/lib/actions/auth"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { NotificationBell } from "@/components/feature/notifications-bell"
import { isStaffRole } from "@/lib/wordle/access"
import type { UserRole } from "@/lib/domain"

/** Célula del PM para el menú del navbar (drilldown /pm/[userId]). */
export type NavCelula = { userId: string; username: string; celula: string | null }

const NAV_ITEMS = [
  { href: "/", label: "Panel", icon: LayoutDashboardIcon, exact: true },
  { href: "/daily-tasks", label: "Tareas diarias", icon: ListChecksIcon },
  { href: "/asistencias", label: "Asistencias", icon: FingerprintIcon },
  { href: "/seguimiento", label: "Iniciativas", icon: CheckSquareIcon },
  { href: "/members", label: "Miembros", icon: UsersIcon },
  { href: "/horas-productividad", label: "Productividad", icon: ClockIcon },
  { href: "/tracking", label: "Seguimiento", icon: MessageSquareTextIcon },
  { href: "/boards", label: "Pizarras", icon: LayoutGridIcon },
  { href: "/calendar", label: "Calendario", icon: CalendarDaysIcon },
  { href: "/vacations", label: "Vacaciones", icon: LuggageIcon },
  { href: "/analytics", label: "Analíticas", icon: BarChart3Icon },
] as const

/** The PM account has a single purpose: read every supervisor's team. */
const PM_NAV_ITEMS = [
  { href: "/pm", label: "Dashboard", icon: LayoutDashboardIcon, exact: true },
  { href: "/pm/actividad", label: "Actividad", icon: ActivityIcon },
  { href: "/pm/horas-productividad", label: "Productividad", icon: ClockIcon },
  { href: "/pm/accesos", label: "Accesos", icon: FingerprintIcon },
  // /pm/seguimiento es la vista ÚNICA de iniciativas del PM: ahí están TODAS
  // (Sheets + plataforma) — /tasks queda fuera del nav del PM.
  { href: "/pm/seguimiento", label: "Iniciativas", icon: CheckSquareIcon },
  { href: "/pm/matcheadores", label: "Matcheadores", icon: UsersIcon },
  { href: "/daily-tasks", label: "Tareas diarias", icon: ListChecksIcon },
  { href: "/pm/vacations", label: "Vacaciones/Calendario", icon: LuggageIcon },
] as const

/**
 * Guardias vive FUERA del raíl principal: es un botón solo-ícono junto al
 * avatar para no desbordar el pill (el label largo "Guardias fin de semana"
 * rompía el layout en desktop y mobile). Misma visibilidad supervisor/PM.
 */
const GUARDIAS_ITEM = {
  href: "/guardias",
  label: "Guardias fin de semana",
  icon: ShieldCheckIcon,
} as const

/** Captcha vive junto a guardias: mismo botón solo-ícono, vista única PM + supervisores. */
const CAPTCHA_ITEM = {
  href: "/captchas",
  label: "Captcha",
  icon: BotIcon,
} as const

/** Team Runner: ícono al lado de Wordle, sin agrandar el rail. */
const RUNNER_ITEM = {
  href: "/kelrun",
  label: "KelRun",
  icon: Gamepad2Icon,
} as const

function isActive(pathname: string, href: string, exact?: boolean) {
  return exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`)
}

/** "nombre.apellido@dominio" → "Nombre Apellido". */
function prettyName(username: string): string {
  return username
    .split("@")[0]
    .replace(/[._-]/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase())
}

function initialsOf(name: string): string {
  return name
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("")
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
      // Sin prefetch (auditoría Vercel 2026-10-28): las páginas son
      // force-dynamic y cada prefetch es una invocación de función.
      prefetch={false}
      aria-label={item.label}
      aria-current={active ? "page" : undefined}
      title={item.label}
      whileTap={{ scale: 0.95 }}
      className={cn(
        "relative isolate flex shrink-0 items-center gap-1 rounded-full px-2 py-1.5",
        "text-[13px] font-medium tracking-tight outline-none",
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
      <item.icon className="size-3.5" aria-hidden="true" />
      <span className="hidden xl:inline">{item.label}</span>
    </MotionLink>
  )
}

/**
 * Menú "Células" del raíl PM — el acceso a los drilldowns /pm/[userId]
 * vive en el navbar. El trigger comparte el layoutId del pill activo:
 * al entrar a una célula, la píldora se desliza desde el ítem del raíl
 * hasta el trigger y muestra el nombre de esa célula.
 */
function CellsMenu({ celulas }: { celulas: NavCelula[] }) {
  const pathname = usePathname()
  const router = useRouter()
  const active = celulas.find((celula) => pathname.startsWith(`/pm/${celula.userId}`)) ?? null
  const triggerLabel = active
    ? active.celula ?? prettyName(active.username)
    : "Células"

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={active ? `Célula ${triggerLabel}` : "Ver células"}
        className={cn(
          "relative isolate flex shrink-0 items-center gap-1 rounded-full px-2 py-1.5 outline-none",
          "text-[13px] font-medium tracking-tight transition-colors duration-200",
          "hover:bg-foreground/5 hover:text-foreground focus-visible:bg-foreground/5 focus-visible:text-foreground",
          "data-[popup-open]:bg-foreground/5 data-[popup-open]:text-foreground",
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
        <LayoutGridIcon className="size-3.5" aria-hidden="true" />
        <span className="hidden xl:inline">{triggerLabel}</span>
        <ChevronDownIcon className="size-3 opacity-60" aria-hidden="true" />
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="center"
        sideOffset={8}
        className="max-h-(--available-height) w-64 overflow-y-auto rounded-2xl bg-popover/90 p-1.5 shadow-xl shadow-foreground/10 backdrop-blur-xl"
      >
        {/* Div decorativo — GroupLabel de base-ui exige contexto Menu.Group. */}
        <div
          role="presentation"
          className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground"
        >
          Células · drilldown
        </div>
        {celulas.map((celula) => {
          const cellActive = pathname.startsWith(`/pm/${celula.userId}`)
          const supervisor = prettyName(celula.username)
          const label = celula.celula ?? supervisor
          return (
            <DropdownMenuItem
              key={celula.userId}
              onClick={() => router.push(`/pm/${celula.userId}`)}
              className="group/cell gap-2.5 rounded-xl px-2 py-2"
            >
              <span
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold",
                  cellActive ? "bg-foreground text-background" : "bg-foreground/8 text-foreground/80",
                )}
                aria-hidden
              >
                {initialsOf(label)}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium text-foreground">{label}</span>
                <span className="truncate text-xs text-muted-foreground">{supervisor}</span>
              </span>
              {cellActive ? (
                <span className="shrink-0 rounded-full bg-foreground/8 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                  Actual
                </span>
              ) : (
                <ArrowUpRightIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/cell:opacity-100" />
              )}
            </DropdownMenuItem>
          )
        })}
        <DropdownMenuSeparator className="-mx-1.5" />
        <DropdownMenuItem
          onClick={() => router.push("/pm")}
          className="rounded-xl px-2 py-2 text-xs text-muted-foreground"
        >
          Ver dashboard completo
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Menú "Miembros" del raíl supervisor: la entrada /members se vuelve
 * dropdown con Miembros (página existente) + Baches/Inactividad. El trigger
 * copia las clases del link supervisor para no romper el raíl.
 */
function MembersMenu() {
  const pathname = usePathname()
  const router = useRouter()
  const entries = [
    { href: "/members", label: "Miembros", icon: UsersIcon },
    { href: "/members/baches", label: "Baches/Inactividad", icon: ActivityIcon },
  ] as const
  const active = entries.some(
    (entry) => pathname === entry.href || pathname.startsWith(`${entry.href}/`),
  )

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label="Miembros"
        aria-current={active ? "page" : undefined}
        title="Miembros"
        className={cn(
          "flex shrink-0 items-center gap-1 rounded-full px-1.5 py-1.5 text-[13px] font-medium transition-all duration-200 outline-none hover:bg-foreground/5 hover:text-foreground focus-visible:bg-foreground/5 focus-visible:text-foreground active:scale-95 xl:px-2",
          active
            ? "bg-foreground text-background shadow-sm hover:bg-foreground hover:text-background"
            : "text-muted-foreground",
        )}
      >
        <UsersIcon className="size-3.5" aria-hidden="true" />
        <span className="hidden 2xl:inline">Miembros</span>
        <ChevronDownIcon className="size-3 opacity-60" aria-hidden="true" />
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="center"
        sideOffset={8}
        className="max-h-(--available-height) w-64 overflow-y-auto rounded-2xl bg-popover/90 p-1.5 shadow-xl shadow-foreground/10 backdrop-blur-xl"
      >
        <div
          role="presentation"
          className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground"
        >
          Miembros
        </div>
        {entries.map((entry) => {
          const entryActive =
            pathname === entry.href || pathname.startsWith(`${entry.href}/`)
          return (
            <DropdownMenuItem
              key={entry.href}
              onClick={() => router.push(entry.href)}
              className="group/member gap-2.5 rounded-xl px-2 py-2"
            >
              <span
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-full",
                  entryActive ? "bg-foreground text-background" : "bg-foreground/8 text-foreground/80",
                )}
                aria-hidden
              >
                <entry.icon className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                {entry.label}
              </span>
              {entryActive ? (
                <span className="shrink-0 rounded-full bg-foreground/8 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                  Actual
                </span>
              ) : (
                <ArrowUpRightIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/member:opacity-100" />
              )}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Menú "Iniciativas" del raíl PM: /pm/seguimiento se vuelve dropdown con
 * Iniciativas (existente) + Baches/Inactividad. El trigger comparte el pill
 * activo animado (layoutId) como CellsMenu.
 */
function PmSeguimientoMenu() {
  const pathname = usePathname()
  const router = useRouter()
  const entries = [
    { href: "/pm/seguimiento", label: "Iniciativas", icon: CheckSquareIcon },
    { href: "/pm/seguimiento/baches", label: "Baches/Inactividad", icon: ActivityIcon },
  ] as const
  const active = pathname.startsWith("/pm/seguimiento")

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label="Iniciativas"
        aria-current={active ? "page" : undefined}
        title="Iniciativas"
        className={cn(
          "relative isolate flex shrink-0 items-center gap-1 rounded-full px-2 py-1.5 outline-none",
          "text-[13px] font-medium tracking-tight transition-colors duration-200",
          "hover:bg-foreground/5 hover:text-foreground focus-visible:bg-foreground/5 focus-visible:text-foreground",
          "data-[popup-open]:bg-foreground/5 data-[popup-open]:text-foreground",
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
        <CheckSquareIcon className="size-3.5" aria-hidden="true" />
        <span className="hidden xl:inline">Iniciativas</span>
        <ChevronDownIcon className="size-3 opacity-60" aria-hidden="true" />
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="center"
        sideOffset={8}
        className="max-h-(--available-height) w-64 overflow-y-auto rounded-2xl bg-popover/90 p-1.5 shadow-xl shadow-foreground/10 backdrop-blur-xl"
      >
        <div
          role="presentation"
          className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground"
        >
          Seguimiento
        </div>
        {entries.map((entry) => {
          const entryActive =
            entry.href === "/pm/seguimiento"
              ? pathname === entry.href
              : pathname.startsWith(entry.href)
          return (
            <DropdownMenuItem
              key={entry.href}
              onClick={() => router.push(entry.href)}
              className="group/pmseek gap-2.5 rounded-xl px-2 py-2"
            >
              <span
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-full",
                  entryActive ? "bg-foreground text-background" : "bg-foreground/8 text-foreground/80",
                )}
                aria-hidden
              >
                <entry.icon className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                {entry.label}
              </span>
              {entryActive ? (
                <span className="shrink-0 rounded-full bg-foreground/8 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                  Actual
                </span>
              ) : (
                <ArrowUpRightIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/pmseek:opacity-100" />
              )}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Menú compacto para pantallas chicas: colapsa todo el raíl en un dropdown,
 * así no se aprietan 11+ íconos en una fila. En desktop no se muestra.
 */
type MobileNavItems = readonly { href: string; label: string; icon: LucideIcon; exact?: boolean }[]

function MobileNavMenu({
  items,
  role,
  celulas,
}: {
  items: MobileNavItems
  role: UserRole
  celulas: NavCelula[]
}) {
  const pathname = usePathname()
  const router = useRouter()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label="Abrir menú"
        title="Menú"
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:bg-foreground/5 focus-visible:text-foreground"
      >
        <MenuIcon className="size-4" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        sideOffset={8}
        className="max-h-(--available-height) w-60 overflow-y-auto rounded-2xl bg-popover/90 p-1.5 shadow-xl shadow-foreground/10 backdrop-blur-xl"
      >
        {items.map((item) => {
          const active = isActive(pathname, item.href, item.exact)
          return (
            <DropdownMenuItem
              key={item.href}
              onClick={() => router.push(item.href)}
              className={cn("gap-2.5 rounded-xl px-2 py-2", active && "bg-foreground/8")}
            >
              <item.icon className="size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                {item.label}
              </span>
              {active ? (
                <span className="shrink-0 rounded-full bg-foreground/8 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                  Actual
                </span>
              ) : null}
            </DropdownMenuItem>
          )
        })}
        {role === "pm" && celulas.length > 0 ? (
          <>
            <DropdownMenuSeparator className="-mx-1.5" />
            <div
              role="presentation"
              className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground"
            >
              Células
            </div>
            {celulas.map((celula) => {
              const label = celula.celula ?? prettyName(celula.username)
              return (
                <DropdownMenuItem
                  key={celula.userId}
                  onClick={() => router.push(`/pm/${celula.userId}`)}
                  className="gap-2.5 rounded-xl px-2 py-2"
                >
                  <span
                    className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground/8 text-[10px] font-semibold text-foreground/80"
                    aria-hidden
                  >
                    {initialsOf(label)}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                    {label}
                  </span>
                </DropdownMenuItem>
              )
            })}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Barra de navegación estilo iOS (pill flotante con glassmorphism).
 *
 * Raíl más ALTO (no más ancho): labels visibles desde lg. Debajo de lg el
 * raíl es compacto (solo iconos). La cuenta PM usa su propio raíl Apple
 * con indicador activo animado; los demás roles mantienen el clásico.
 */
export function AppNav({
  username,
  role,
  celulas = [],
}: {
  username: string
  role: UserRole
  /** Solo PM: células para el menú de drilldowns del navbar. */
  celulas?: NavCelula[]
}) {
  const pathname = usePathname()
  const items = role === "pm" ? PM_NAV_ITEMS : NAV_ITEMS
  const guardiasActive = isActive(pathname, GUARDIAS_ITEM.href)
  const GuardiasIcon = GUARDIAS_ITEM.icon
  const captchasActive = isActive(pathname, CAPTCHA_ITEM.href)
  const CaptchaIcon = CAPTCHA_ITEM.icon
  const runnerActive = isActive(pathname, RUNNER_ITEM.href)
  const activeLabel =
    (items.find((item) => isActive(pathname, item.href, "exact" in item && item.exact)) as
      | { label: string }
      | undefined)?.label ?? ""

  // /guardias gets a slim sheet-style bar instead of the full pill rail:
  // route-scoped here (pathname check), so no other page is affected. The
  // board keeps every action (reintentar, rescan, export, guardar live in
  // the sheet toolbar); only the global nav chrome collapses to a back
  // affordance + title + the essential user cluster (notifications, profile,
  // sign out), recovering ~40px of vertical room for the no-scroll fit.
  const onGuardiasRoute = pathname === "/guardias" || pathname.startsWith("/guardias/")
  // Team Runner es inmersivo: oculta el nav global; la página trae su propio header.
  if (pathname === "/kelrun" || pathname === "/mis-tareas/kelrun" || pathname === "/kelrun-preview") return null
  if (onGuardiasRoute) {
    return (
      <header className="sticky top-0 z-40 border-b border-foreground/10 bg-background/80 backdrop-blur-xl">
        <nav
          aria-label="Navegación mínima de guardias"
          className="mx-auto flex h-9 w-full max-w-screen-2xl items-center justify-between gap-2 px-3 sm:px-4"
        >
          <Link
            href="/"
            aria-label="Volver al panel"
            title="Volver al panel"
            className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Panel</span>
          </Link>
          <p className="min-w-0 flex-1 truncate text-center text-xs font-medium text-foreground">
            Guardias fin de semana
          </p>
          <div className="flex shrink-0 items-center gap-0.5">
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

  return (
    <header className="sticky top-3 z-40 mx-auto w-full max-w-screen-2xl px-3 sm:px-4">
      <nav
        aria-label="Navegación principal"
        className="flex min-w-0 flex-nowrap items-center justify-center gap-0 overflow-hidden rounded-2xl border border-foreground/10 bg-background/70 px-1.5 py-2 shadow-lg shadow-foreground/5 backdrop-blur-xl sm:gap-0.5 sm:px-2 sm:py-2.5"
      >
        {/* En pantallas chicas: menú colapsado + label activo; en xl: espaciador para centrar el raíl. */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <div className="xl:hidden">
            <MobileNavMenu items={items as MobileNavItems} role={role} celulas={celulas} />
          </div>
          <span className="truncate text-[13px] font-medium text-foreground xl:hidden">
            {activeLabel}
          </span>
        </div>
        <div
          className={cn(
            "mx-auto hidden min-w-0 flex-nowrap items-center justify-center-safe gap-0 overflow-x-auto whitespace-nowrap px-1 [-ms-overflow-style:none] [scrollbar-width:none] sm:gap-0.5 sm:px-1.5 xl:flex [&::-webkit-scrollbar]:hidden",
            // PM: raíl corto, mismo centrado con un poco más de aire.
            // justify-center-safe: centrado en desktop + mobile, pero sin
            // recortar la izquierda cuando el raíl desborda (scroll).
            role === "pm" ? "gap-0.5 sm:gap-1" : "",
          )}
        >
          {items.map((item) => {
            const active = isActive(pathname, item.href, "exact" in item && item.exact)
            if (role === "pm") {
              if (item.href === "/pm/seguimiento") {
                return <PmSeguimientoMenu key={item.href} />
              }
              return <PmNavItem key={item.href} item={item} active={active} />
            }
            if (item.href === "/members") {
              return <MembersMenu key={item.href} />
            }
            return (
              <Link
                key={item.href}
                href={item.href}
                // Sin prefetch: ver nota en PmNavItem (coste de invocaciones).
                prefetch={false}
                aria-label={item.label}
                aria-current={active ? "page" : undefined}
                title={item.label}
                className={cn(
                  "flex shrink-0 items-center gap-1 rounded-full px-1.5 py-1.5 text-[13px] font-medium text-muted-foreground transition-all duration-200 hover:bg-foreground/5 hover:text-foreground active:scale-95 xl:px-2",
                  active &&
                    "bg-foreground text-background shadow-sm hover:bg-foreground hover:text-background",
                )}
              >
                <item.icon className="size-3.5" aria-hidden="true" />
                <span className="hidden 2xl:inline">{item.label}</span>
              </Link>
            )
          })}

          {role === "pm" && celulas.length > 0 ? (
            <>
              <span className="mx-1 hidden h-4 w-px bg-foreground/10 sm:block" aria-hidden />
              <CellsMenu celulas={celulas} />
            </>
          ) : null}
        </div>

        <div className="flex flex-1 shrink-0 items-center justify-end gap-0.5 sm:gap-1.5">
          <span className="mx-0.5 hidden h-4 w-px bg-foreground/10 sm:block" aria-hidden />
          <Link
            href={GUARDIAS_ITEM.href}
            prefetch={false}
            aria-label={GUARDIAS_ITEM.label}
            aria-current={guardiasActive ? "page" : undefined}
            title={GUARDIAS_ITEM.label}
            className={cn(
              "inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-foreground/5 active:scale-95",
              guardiasActive
                ? "bg-foreground text-background shadow-sm hover:bg-foreground hover:text-background"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <GuardiasIcon className="size-3.5" aria-hidden="true" />
          </Link>
          <Link
            href={CAPTCHA_ITEM.href}
            prefetch={false}
            aria-label={CAPTCHA_ITEM.label}
            aria-current={captchasActive ? "page" : undefined}
            title={CAPTCHA_ITEM.label}
            className={cn(
              "inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-foreground/5 active:scale-95",
              captchasActive
                ? "bg-foreground text-background shadow-sm hover:bg-foreground hover:text-background"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <CaptchaIcon className="size-3.5" aria-hidden="true" />
          </Link>
          {isStaffRole(role) ? (
            <Link
              href={RUNNER_ITEM.href}
              prefetch={false}
              aria-label={RUNNER_ITEM.label}
              aria-current={runnerActive ? "page" : undefined}
              title={RUNNER_ITEM.label}
              className={cn(
                "inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-foreground/5 active:scale-95",
                runnerActive
                  ? "bg-foreground text-background shadow-sm hover:bg-foreground hover:text-background"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <img src="/robot_navbar_white.ico" alt="" className="size-3.5 object-contain" aria-hidden="true" />
            </Link>
          ) : null}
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
