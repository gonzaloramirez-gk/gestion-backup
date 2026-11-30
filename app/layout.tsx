import type { Metadata } from "next";
import { headers } from "next/headers";
import { ThemeProvider } from "next-themes";

import "./globals.css";
import "@smastrom/react-rating/style.css";
import "@excalidraw/excalidraw/index.css";
import { AppNav } from "@/components/layout/app-nav";
import { Toaster } from "@/components/ui/sonner";
import { CommandPaletteProvider } from "@/components/feature/command-palette-provider";
import { getCurrentUser } from "@/lib/auth-guard";
import { getPersonByEmail } from "@/lib/db/repos/people-switch";
import { listSupervisorsForPm } from "@/lib/db/repos/users-switch";
import { getAppUrl } from "@/lib/app-url";

const appUrl = getAppUrl();

export const metadata: Metadata = {
  title: { default: "Gestión", template: "%s · Gestión" },
  description: "Gestión Matcheador - Grupo Kelsoft.",
  // Base para URLs absolutas (og:image y cía la necesitan para Slack/WhatsApp).
  // Sin APP_URL no se fija base: en local no hay unfurl de todos modos.
  ...(appUrl ? { metadataBase: new URL(appUrl) } : null),
  // Preview al compartir el link (Slack/WhatsApp): la imagen vive en
  // public/og-image.png. Las dimensiones declaradas deben coincidir con el
  // archivo real. Sin ese archivo, el link sale sin imagen.
  openGraph: {
    title: "Gestión · Grupo Kelsoft",
    description: "Gestión Matcheador - Grupo Kelsoft.",
    images: [{ url: "/og-image.png", width: 1734, height: 907, alt: "Gestión · Grupo Kelsoft" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "Gestión · Grupo Kelsoft",
    description: "Gestión Matcheador - Grupo Kelsoft.",
    images: ["/og-image.png"],
  },
  // Brand icon set (public/) replaces the Next/Vercel default. With no
  // app/favicon.ico, Next serves /favicon.ico from public; the rest of the
  // set (PNG sizes, apple-touch, manifest) is wired explicitly here.
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/favicon-32x32.png", type: "image/png", sizes: "32x32" },
      { url: "/favicon-16x16.png", type: "image/png", sizes: "16x16" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
  manifest: "/site.webmanifest",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser()
  // El shell se elige por RUTA, no por la existencia de `person_session`: un
  // staff con doble sesión debe conservar su navbar fuera de /mis-tareas.
  // El proxy inyecta x-pathname en el request.
  const pathname = (await headers()).get("x-pathname") ?? ""
  const isPersonArea = pathname === "/mis-tareas" || pathname.startsWith("/mis-tareas/")

  let username = "Usuario"
  let role: "supervisor" | "pm" = "supervisor"
  // Células del PM para el navbar (drilldown /pm/[userId] desde cualquier página).
  let pmCelulas: { userId: string; username: string; celula: string | null }[] = []
  // Staff que además tiene una persona con su mismo email: puede abrir
  // /mis-tareas sin perder la sesión de staff. Best-effort: si falla la
  // consulta, el acceso simplemente no aparece.
  let canUseMisTareas = false

  if (user) {
    username = user.username
    role = user.role
    if (!isPersonArea) {
      try {
        canUseMisTareas = Boolean(await getPersonByEmail(user.username))
      } catch {
        canUseMisTareas = false
      }
    }
    // Palette data (members + tasks) lazy-loads on first ⌘K open via a
    // server action — the layout never preloads it (two heavy queries saved
    // on every supervisor render).
    if (user.role === "pm") {
      const supervisors = await listSupervisorsForPm()
      pmCelulas = supervisors.map((s) => ({ userId: s.id, username: s.username, celula: s.celula }))
    }
  }

  return (
    <html lang="es" className="h-full antialiased" suppressHydrationWarning>
      <body className="flex min-h-full flex-col" suppressHydrationWarning>
        <ThemeProvider attribute="class" defaultTheme="dark" forcedTheme="dark" enableSystem={false}>
          {isPersonArea ? (
            // Person shell renders its own header/sidebar/footer — no AppNav,
            // no supervisor container.
            <>{children}</>
          ) : (
            <>
              {user ? (
                <>
                  <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:ring-2 focus:ring-ring">
                    Saltar al contenido principal
                  </a>
                  <AppNav
                    username={username}
                    role={role}
                    celulas={pmCelulas}
                    canUseMisTareas={canUseMisTareas}
                  />
                  <CommandPaletteProvider />
                </>
              ) : null}
              <main
                id="main-content"
                tabIndex={-1}
                className={`mx-auto w-full ${role === "pm" ? "max-w-7xl" : "max-w-5xl"} flex-1 px-4 py-8 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-6 lg:px-8`}
              >
                {children}
              </main>
            </>
          )}
          <Toaster richColors position="top-center" />
        </ThemeProvider>
      </body>
    </html>
  );
}
