/**
 * Reglas escritas de vacaciones (VR-10) — contenido SOLO (la página lo
 * compone dentro de la card unificada). Grupos temáticos en tarjetas con
 * fondo, texto grande y claro; vocabulario de UI: "semanas" (el dominio
 * habla de "bloques").
 */
import {
  CalendarDaysIcon,
  CalendarRangeIcon,
  ShieldCheckIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

const GROUPS: Array<{ title: string; icon: LucideIcon; rules: string[] }> = [
  {
    title: "Cuándo podés pedir",
    icon: CalendarRangeIcon,
    rules: [
      "Octubre y diciembre de 2026, y de enero a agosto de 2027.",
      "También valen el 30/11/2026 y el 31/05/2027: terminan en el mes habilitado siguiente.",
      "Una semana puede empezar en un mes y terminar en el siguiente.",
      "Los pedidos se hacen con al menos 30 días de anticipación (en octubre podés planificar sin ese límite).",
    ],
  },
  {
    title: "Semanas y bloques",
    icon: CalendarDaysIcon,
    rules: [
      "Cada pedido tiene de 1 a 2 semanas de 7 días (lun→dom), seguidas o separadas.",
      "Cada semana arranca un lunes; si es feriado, el martes (o miércoles si ambos lo son).",
      "Una persona por semana en la célula: no podés pisar las vacaciones de un compañero.",
    ],
  },
  {
    title: "Aprobación y cambios",
    icon: ShieldCheckIcon,
    rules: [
      "Doble aprobación: tu supervisor y el PM.",
      "Los cambios y cancelaciones los hace tu supervisor: avisale con al menos 30 días de anticipación.",
    ],
  },
];

export function VacationRulesCard() {
  return (
    <dl className="grid gap-3 md:grid-cols-3">
      {GROUPS.map((group) => (
        <div
          key={group.title}
          className="rounded-2xl bg-muted/40 p-4 ring-1 ring-foreground/5"
        >
          <dt className="flex items-center gap-2.5 text-sm font-semibold text-foreground">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-foreground/5 text-foreground ring-1 ring-foreground/10">
              <group.icon className="size-4" aria-hidden />
            </span>
            {group.title}
          </dt>
          <ul className="mt-3 space-y-2.5">
            {group.rules.map((rule) => (
              <li
                key={rule}
                className="flex items-start gap-2.5 text-sm leading-relaxed text-foreground/80"
              >
                <span
                  className="mt-2 size-1.5 shrink-0 rounded-full bg-foreground/40"
                  aria-hidden
                />
                <span>{rule}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </dl>
  );
}
