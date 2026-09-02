/**
 * URL pública de la app (origen absoluto, sin barra final) — para redirects y
 * OAuth detrás de proxies (Dokploy/Traefik), donde el Host que llega al
 * contenedor puede no ser el público (p.ej. localhost:3000). Sin APP_URL →
 * undefined: los callers resuelven contra request.url como siempre.
 */
export function getAppUrl(): string | undefined {
  const raw = process.env.APP_URL?.trim()
  return raw ? raw.replace(/\/+$/, "") : undefined
}