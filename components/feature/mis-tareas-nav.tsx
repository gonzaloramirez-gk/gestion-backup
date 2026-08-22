"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import type { LucideIcon } from "lucide-react"

import { cn } from "@/lib/utils"

export type MisTareasNavItem = {
  href: string
  label: string
  icon: LucideIcon
  soon?: boolean
}

/** Sidebar del mundo mis-tareas: destaca el item según el pathname actual. */
export function MisTareasNav({ items }: { items: MisTareasNavItem[] }) {
  const pathname = usePathname()
  return (
    <nav aria-label="Navegación" className="flex gap-1 overflow-x-auto md:flex-col md:gap-1">
      {items.map((item) => {
        const active = item.soon ? false : pathname === item.href || pathname.startsWith(`${item.href}/`)
        return (
          <Link
            key={item.label}
            href={item.href}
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
            <item.icon className="size-4" aria-hidden />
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