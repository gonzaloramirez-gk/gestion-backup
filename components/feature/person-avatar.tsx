import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"

/**
 * Single source of truth for member initials.
 * Formula: first letters of the first two words, uppercased.
 */
export function getInitials(name: string): string {
  return name
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("")
}

/**
 * Only https: URLs are safe to render as <img> src. Server-persisted OAuth
 * picture claims are trusted, but a non-http(s) value must never reach src.
 */
function isHttpUrl(value: string): boolean {
  return value.startsWith("https://")
}

type PersonAvatarProps = {
  name: string
  /** Google photo URL (people.picture). Null/undefined = initials fallback. */
  picture?: string | null
  /** Hex color for the initials fallback background. */
  displayColor?: string | null
  /** Size/shape override (e.g. "size-6 text-[10px]"). Defaults to "size-9". */
  className?: string
}

/**
 * Member avatar with Google-photo primary and initials fallback.
 *
 * Uses the shadcn Avatar (Base UI) with a raw <img> via AvatarImage — NOT
 * next/image — on purpose: Google photos are per-user remote content
 * (lh3.googleusercontent.com) with variable availability. next/image would
 * require images.remotePatterns in next.config.ts and routes every avatar
 * through the optimizer (added latency + build-time remote validation).
 * The fixed-size Avatar root (size-* class) reserves layout space, so there
 * is no CLS; referrerPolicy="no-referrer" is required by Google for
 * cross-origin photo serving; loading="lazy" + decoding="async" keep lists
 * cheap to render.
 */
export function PersonAvatar({ name, picture, displayColor, className }: PersonAvatarProps) {
  const safePicture = picture && isHttpUrl(picture) ? picture : null
  return (
    <Avatar className={className ?? "size-9"} aria-hidden={false} title={name}>
      {safePicture ? (
        <AvatarImage
          src={safePicture}
          alt={name}
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
        />
      ) : null}
      <AvatarFallback
        style={displayColor ? { backgroundColor: displayColor } : undefined}
        className={
          displayColor
            ? "font-semibold text-primary-foreground"
            : undefined
        }
        aria-hidden={safePicture ? true : undefined}
      >
        {getInitials(name)}
      </AvatarFallback>
    </Avatar>
  )
}
