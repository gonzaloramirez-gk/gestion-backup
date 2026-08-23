/**
 * Reglas escritas de vacaciones (VR-10) — siempre visibles en la página.
 */
import { AppleCard, AppleCardDescription, AppleCardTitle } from "@/components/feature/card"

const RULES = [
  "Cada pedido tiene de 1 a 3 bloques de 7 días (lun→dom), CONSECUTIVOS (semanas seguidas) o SALTEADOS (distintas semanas o meses).",
  "Cada bloque tiene que empezar un lunes. Si el lunes es feriado, el bloque arranca el martes (y si lunes y martes son feriados, el miércoles) — el feriado no consume días.",
  "El máximo de bloques lo define tu supervisor o el PM en la configuración: 2 por defecto (14 días), hasta 3 (21 días) para quienes los tengan asignados.",
  "Meses habilitados: octubre y diciembre 2026, y enero a agosto 2027 (noviembre 2026 y mayo 2027 están excluidos).",
  "Cada bloque puede cruzar de mes, pero como máximo 3 días corridos en el mes siguiente.",
  "No puede haber dos personas de la misma célula de vacaciones al mismo tiempo: si un compañero ya tiene una semana pedida, tu bloque se rechaza.",
  "Podés editar o cancelar tu pedido (incluso aprobado) siempre que falten al menos 30 días al inicio de CADA bloque.",
  "Cada pedido necesita la aprobación de un supervisor de tu célula y la del PM.",
]

export function VacationRulesCard() {
  return (
    <AppleCard>
      <AppleCardTitle>Reglas de vacaciones</AppleCardTitle>
      <AppleCardDescription>Leé las reglas antes de pedir: cada rechazo te explica el motivo.</AppleCardDescription>
      <ul className="space-y-2">
        {RULES.map((rule) => (
          <li key={rule} className="flex items-start gap-2.5 text-sm text-muted-foreground">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-foreground/30" aria-hidden />
            <span>{rule}</span>
          </li>
        ))}
      </ul>
    </AppleCard>
  )
}