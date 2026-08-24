/**
 * Reglas escritas de vacaciones (VR-10) — contenido SOLO (la página lo
 * compone dentro de la card unificada). 3 columnas temáticas con icono y
 * viñetas cortas; vocabulario de UI: "semanas" (el dominio habla de
 * "bloques").
 */
import { CalendarDaysIcon, CalendarRangeIcon, ShieldCheckIcon } from "lucide-react"
import type { LucideIcon } from "lucide-react"

const GROUPS: Array<{ title: string; icon: LucideIcon; rules: string[] }> = [
  {
    title: "Cuándo podés pedir",
    icon: CalendarRangeIcon,
    rules: [
      "Habilitados: oct y dic 2026, ene a ago 2027. También el 30 nov 2026 y el 31 may 2027 (terminan en el mes habilitado siguiente).",
      "Una semana puede empezar en un mes y terminar en el siguiente, sin límite.",
    ],
  },
  {
    title: "Semanas y bloques",
    icon: CalendarDaysIcon,
    rules: [
      "Cada pedido tiene 1 o 2 semanas de 7 días (lun→dom): juntas (14 días seguidos) o separadas (dos bloques de 7 días).",
      "Empiezan un lunes; si es feriado, arrancan el martes (o miércoles si ambos).",
      "Una persona por semana en la célula: no podés pisar vacaciones de un compañero.",
    ],
  },
  {
    title: "Aprobación y cambios",
    icon: ShieldCheckIcon,
    rules: [
      "Doble aprobación: un supervisor de tu célula y el PM.",
      "Podés editar o cancelar (incluso aprobado) con al menos 30 días antes de cada semana.",
    ],
  },
]

export function VacationRulesCard() {
  return (
    <dl className="grid gap-6 md:grid-cols-3">
      {GROUPS.map((group) => (
        <div key={group.title} className="space-y-2.5">
          <dt className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-foreground/5 text-foreground">
              <group.icon className="size-4" aria-hidden />
            </span>
            {group.title}
          </dt>
          <ul className="space-y-1.5">
            {group.rules.map((rule) => (
              <li key={rule} className="flex items-start gap-2 text-[13px] leading-relaxed text-muted-foreground">
                <span className="mt-[7px] size-1 shrink-0 rounded-full bg-foreground/30" aria-hidden />
                <span>{rule}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </dl>
  )
}