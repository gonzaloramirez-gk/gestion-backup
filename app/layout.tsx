import type { Metadata } from "next";
import { cookies } from "next/headers";
import { ThemeProvider } from "next-themes";

import "./globals.css";
import "@smastrom/react-rating/style.css";
import "@excalidraw/excalidraw/index.css";
import { AppNav } from "@/components/layout/app-nav";
import { Toaster } from "@/components/ui/sonner";
import { CommandPaletteProvider } from "@/components/feature/command-palette-provider";
import { getCurrentUserId } from "@/lib/auth";
import { getMembers } from "@/lib/services/members";
import { getAllTasks } from "@/lib/services/tasks";
import { getUserById, listSupervisorsForPm } from "@/lib/db/repos/users";

export const metadata: Metadata = {
  title: { default: "Tracker", template: "%s · Tracker" },
  description: "Gestión Matcheador - Grupo Kelsoft.",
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
  const userId = await getCurrentUserId()
  // Person area (/mis-tareas) has its own full shell — the supervisor main
  // container (max-w-5xl + AppNav) must NOT wrap it.
  const personSession = (await cookies()).get("person_session")?.value

  let username = "Usuario"
  let role: "supervisor" | "pm" = "supervisor"
  let members: Awaited<ReturnType<typeof getMembers>> = []
  let tasks: Awaited<ReturnType<typeof getAllTasks>> = []
  // Células del PM para el navbar (drilldown /pm/[userId] desde cualquier página).
  let pmCelulas: { userId: string; username: string; celula: string | null }[] = []

  if (userId) {
    const user = await getUserById(userId)
    username = user?.username ?? "Usuario"
    role = user?.role ?? "supervisor"
    // The PM has no roster of their own — skip preloading tenant data.
    if (user?.role === "pm") {
      const supervisors = await listSupervisorsForPm()
      pmCelulas = supervisors.map((s) => ({ userId: s.id, username: s.username, celula: s.celula }))
    } else {
      ;[members, tasks] = await Promise.all([getMembers(userId), getAllTasks()])
    }
  }

  return (
    <html lang="es" className="h-full antialiased" suppressHydrationWarning>
      <body className="flex min-h-full flex-col">
        <ThemeProvider attribute="class" defaultTheme="dark" enableSystem={false}>
          {personSession ? (
            // Person shell renders its own header/sidebar/footer — no AppNav,
            // no supervisor container.
            <>{children}</>
          ) : (
            <>
              {userId ? (
                <>
                  <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:ring-2 focus:ring-ring">
                    Saltar al contenido principal
                  </a>
                  <AppNav username={username} role={role} celulas={pmCelulas} />
                  <CommandPaletteProvider members={members} tasks={tasks} />
                </>
              ) : null}
              <main
                id="main-content"
                tabIndex={-1}
                // Mismo ancho para ambos roles: las páginas de supervisor (p.ej.
                // /seguimiento) usan layouts anchos y el 5xl las apretaba.
                className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-6 lg:px-8"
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
