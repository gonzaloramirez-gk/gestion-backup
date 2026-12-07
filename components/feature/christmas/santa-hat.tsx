import { cn } from "@/lib/utils"

/**
 * Santa hat used on top of the greeting. It is the image the user picked,
 * with its original checkerboard background removed and trimmed to the hat
 * (public/christmas/santa-hat.png). Decorative only.
 */
export function SantaHat({ className }: { className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- tiny local decoration; no optimizer needed
    <img
      src="/christmas/santa-hat.png"
      alt=""
      aria-hidden
      draggable={false}
      width={512}
      height={415}
      className={cn("pointer-events-none select-none", className)}
    />
  )
}
