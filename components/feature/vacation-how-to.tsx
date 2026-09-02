/**
 * Cómo pedir vacaciones — guía paso a paso (VR-10). Contenido SOLO (la página
 * lo compone dentro de la card unificada). Estilo Apple: pasos con badge
 * numerado + icono, título semibold y una línea de descripción.
 */
import {
  CalendarDaysIcon,
  ListChecksIcon,
  MessageSquareTextIcon,
  SendIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

const STEPS: Array<{ icon: LucideIcon; title: string; text: string }> = [
  {
    icon: CalendarDaysIcon,
    title: "Elegí tus semanas",
    text: "Tocá un lunes en el calendario para sumar una semana de 7 días (lun→dom). Las semanas a menos de 30 días no están disponibles, salvo en octubre.",
  },
  {
    icon: ListChecksIcon,
    title: "Revisá tu plan",
    text: "Debajo del calendario: fechas, feriados y reglas de cada semana elegida.",
  },
  {
    icon: SendIcon,
    title: "Enviá el pedido",
    text: "Lo aprueban un supervisor de tu célula y el PM. Seguís el estado en Mis pedidos.",
  },
  {
    icon: MessageSquareTextIcon,
    title: "Cambios: avisá a tu supervisor",
    text: "Para editar fechas o cancelar un pedido, avisale a tu supervisor con 30 días o más de anticipación como mínimo.",
  },
];

export function VacationHowTo() {
  return (
    <ol className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {STEPS.map((step, index) => (
        <li key={step.title} className="flex gap-3">
          <span className="relative flex size-9 shrink-0 items-center justify-center rounded-full bg-foreground/5 text-foreground">
            <step.icon className="size-4" aria-hidden />
            <span
              className="absolute -top-1 -right-1 flex size-4 items-center justify-center rounded-full bg-foreground text-[10px] font-semibold text-background"
              aria-hidden
            >
              {index + 1}
            </span>
          </span>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-foreground">
              {step.title}
            </p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {step.text}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}
