import { Slider as SliderPrimitive } from "@base-ui/react/slider"

import { cn } from "@/lib/utils"

/**
 * Normaliza el valor de un Slider Base-UI de un solo thumb a número.
 *
 * Contrato real del primitivo (verificado en
 * `@base-ui/react/slider` 1.6): con `value={[n]}` (una sola entrada) el
 * Root ve `range=true` pero el Control ve `range=false`
 * (`values.length > 1`), así que el pointer (drag/track-press) emite un
 * ESCALAR mientras que el teclado (input oculto → Root.handleInputChange)
 * emite un ARRAY de una entrada. Aceptar solo una de las dos formas deja el
 * thumb congelado para la otra vía — aceptar ambas es el contrato.
 *
 * Devuelve undefined ante NaN/no-finito/vacío para no ensuciar el estado.
 */
export function sliderSingleValue(value: number | readonly number[]): number | undefined {
  const next = Array.isArray(value) ? value[0] : value
  return typeof next === "number" && Number.isFinite(next) ? next : undefined
}

/**
 * Props cableadas del slider "minutos a justificar" (baches-partial-justify):
 * un solo thumb, default al resto pendiente, min 1, max resto, paso 1′.
 * El `onValueChange` tolera ambas formas de Base-UI (escalar del pointer,
 * array del teclado), redondea a entero y clampa a [1, max].
 */
export function minutesSliderProps(
  sel: number,
  pending: number,
  onMinutes: (minutes: number) => void,
): {
  value: [number]
  min: number
  max: number
  step: number
  onValueChange: (value: number | readonly number[]) => void
} {
  const max = Math.max(1, Math.round(pending))
  const clamp = (n: number): number => Math.min(Math.max(1, Math.round(n)), max)
  return {
    value: [clamp(sel)],
    min: 1,
    max,
    step: 1,
    onValueChange: (value) => {
      const next = sliderSingleValue(value)
      if (next !== undefined) onMinutes(clamp(next))
    },
  }
}

function Slider({
  className,
  defaultValue,
  value,
  min = 0,
  max = 100,
  ...props
}: SliderPrimitive.Root.Props) {
  const _values = Array.isArray(value)
    ? value
    : Array.isArray(defaultValue)
      ? defaultValue
      : [min, max]

  return (
    <SliderPrimitive.Root
      className={cn("data-horizontal:w-full data-vertical:h-full", className)}
      data-slot="slider"
      defaultValue={defaultValue}
      value={value}
      min={min}
      max={max}
      thumbAlignment="edge"
      {...props}
    >
      <SliderPrimitive.Control className="relative flex w-full touch-none items-center select-none data-disabled:opacity-50 data-vertical:h-full data-vertical:min-h-40 data-vertical:w-auto data-vertical:flex-col">
        <SliderPrimitive.Track
          data-slot="slider-track"
          className="relative grow overflow-hidden rounded-full bg-muted select-none data-horizontal:h-1 data-horizontal:w-full data-vertical:h-full data-vertical:w-1"
        >
          <SliderPrimitive.Indicator
            data-slot="slider-range"
            className="bg-primary select-none data-horizontal:h-full data-vertical:w-full"
          />
        </SliderPrimitive.Track>
        {Array.from({ length: _values.length }, (_, index) => (
          <SliderPrimitive.Thumb
            data-slot="slider-thumb"
            key={index}
            index={index}
            className="relative block size-4 shrink-0 cursor-grab rounded-full border border-ring bg-white ring-ring/50 transition-[color,box-shadow] select-none after:absolute after:-inset-2 hover:ring-3 focus-visible:ring-3 focus-visible:outline-hidden active:cursor-grabbing active:ring-3 disabled:pointer-events-none disabled:opacity-50"
          />
        ))}
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  )
}

export { Slider }
