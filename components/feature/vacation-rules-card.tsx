/**
 * Reglas escritas de vacaciones (VR-10) — siempre visibles, agrupadas en 3
 * temas con tono didáctico. Vocabulario de UI: "semanas" (el dominio habla de
 * "bloques").
 */
import { AppleCard, AppleCardDescription, AppleCardTitle } from "@/components/feature/card"

const GROUPS: Array<{ title: string; rules: string[] }> = [
  {
    title: "Cuándo podés pedir",
    rules: [
      "Meses habilitados: octubre y diciembre 2026, y enero a agosto 2027 (noviembre 2026 y mayo 2027 están excluidos).",
      "Cada semana puede cruzar de mes, pero como máximo 3 días corridos en el mes siguiente.",
    ],
  },
  {
    title: "Semanas y bloques",
    rules: [
      "Cada pedido tiene de 1 a 3 semanas de 7 días (lun→dom), consecutivas (semanas seguidas) o salteadas (distintas semanas o meses).",
      "Cada semana tiene que empezar un lunes. Si el lunes es feriado, arranca el martes (y si lunes y martes son feriados, el miércoles) — el feriado no consume días.",
      "El máximo de semanas lo define tu supervisor o el PM en la configuración: 2 por defecto (14 días), hasta 3 (21 días) para quienes las tengan asignadas.",
      "No puede haber dos personas de la misma célula de vacaciones al mismo tiempo: si un compañero ya tiene una semana pedida, tu pedido se rechaza.",
    ],
  },
  {
    title: "Aprobación y cambios",
    rules: [
      "Cada pedido necesita la aprobación de un supervisor de tu célula y la del PM.",
      "Podés editar o cancelar tu pedido (incluso aprobado) siempre que falten al menos 30 días al inicio de CADA semana.",
    ],
  },
]

export function VacationRulesCard() {
  return (
    <AppleCard>
      <AppleCardTitle>Reglas de vacaciones</AppleCardTitle>
      <AppleCardDescription>Leé las reglas antes de pedir: cada rechazo te explica el motivo.</AppleCardDescription>
      <dl className="space-y-4">
        {GROUPS.map((group) => (
          <div key={group.title}>
            <dt className="mb-1.5 text-sm font-semibold text-foreground">{group.title}</dt>
            <ul className="space-y-1.5">
              {group.rules.map((rule) => (
                <li key={rule} className="flex items-start gap-2.5 text-sm text-muted-foreground">
                  <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-foreground/30" aria-hidden />
                  <span>{rule}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </dl>
    </AppleCard>
  )
}
