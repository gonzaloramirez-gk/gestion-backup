import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    serverActions: {
      // Boards can embed pasted images as base64 data URLs, which easily
      // exceed the default 1 MB action body limit (a single screenshot can
      // already do it). Keep headroom over the scene size guard in
      // lib/services/boards.ts (32 MB).
      bodySizeLimit: "40mb",
    },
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
};

export default nextConfig;
