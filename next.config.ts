import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Modo dev detrás de un proxy (Dokploy/Traefik): next dev bloquea por
  // seguridad los recursos de desarrollo cuando el Origin no es localhost
  // ("Blocked cross-origin request to Next.js dev resource"). ALLOWED_DEV_ORIGINS
  // es una lista de HOSTNAMES separada por comas (admite wildcards, p.ej.
  // "*.sslip.io") que Next permite en dev. Solo aplica en desarrollo.
  allowedDevOrigins: process.env.ALLOWED_DEV_ORIGINS
    ? process.env.ALLOWED_DEV_ORIGINS.split(",")
        .map((origin) => origin.trim())
        .filter(Boolean)
    : [],
  experimental: {
    // Next 16 arranca el Client Cache de rutas dinámicas en 0: volver atrás o
    // reabrir la misma página vuelve a pedir el RSC al servidor. 300 s reutiliza
    // el payload en navegaciones repetidas sin volver las páginas estáticas
    // (Fase 1 CPU Vercel 2026-12: cada RSC fresco es un SSR force-dynamic; el
    // ir-y-viene entre pantallas dentro de 5 min queda sin costo de servidor).
    // La frescura no depende de este valor: SyncWatcher fuerza router.refresh()
    // cuando cambia la versión de datos (gap mínimo 10 min entre refreshes).
    staleTimes: {
      dynamic: 300,
      static: 300,
    },
    serverActions: {
      // Boards can embed pasted images as base64 data URLs, which easily
      // exceed the default 1 MB action body limit (a single screenshot can
      // already do it). Keep headroom over the scene size guard in
      // lib/services/boards.ts (32 MB).
      bodySizeLimit: "40mb",
    },
  },
  // El diccionario del wordle se lee con readFileSync en runtime, no con un
  // import: sin esto el tracer de Next no lo mete en el bundle de las
  // funciones y el juego queda sin palabras en producción (el deploy incluye
  // los JSON, pero la función serverless no los encuentra en /var/task).
  outputFileTracingIncludes: {
    "/wordle": ["./data/wordle/**/*"],
    "/mis-tareas/wordle": ["./data/wordle/**/*"],
    "/api/wordle/*": ["./data/wordle/**/*"],
  },
  // El service worker nunca debe quedar cacheado viejo: sin headers, /public
  // se sirve con `public, max-age=0` y el SW podría sobrevivir a deploys.
  // Combinado con `updateViaCache: "none"` en el registro, el navegador
  // siempre pide la versión fresca de /sw.js.
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }],
      },
    ]
  },
  // Compat una versión: /guaridas → /guardias (308 permanente). Cubre página
  // y API (los tabs vivos con el bundle viejo siguen firmando por redirect;
  // el auth acepta ambos canales durante una versión).
  async redirects() {
    return [
      { source: "/guaridas", destination: "/guardias", permanent: true },
      { source: "/guaridas/:path*", destination: "/guardias/:path*", permanent: true },
      { source: "/api/guaridas/:path*", destination: "/api/guardias/:path*", permanent: true },
    ]
  },
};

export default nextConfig;
