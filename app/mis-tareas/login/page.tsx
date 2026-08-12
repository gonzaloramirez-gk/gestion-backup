import type { Metadata } from "next"
import { LogInIcon } from "lucide-react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Button } from "@/components/ui/button"

export const metadata: Metadata = {
  title: "Ingresar · Mis tareas",
}

/**
 * /mis-tareas/login — Google Workspace login for the person area.
 * Exempt from the proxy gate; the button starts the OAuth dance
 * (/api/auth/google: PKCE + state CSRF, hd pre-filter).
 *
 * NOTE: the button is a plain <a>, NOT a Next.js <Link>: the target is a
 * route handler that 302s to Google, and Link's client-side RSC fetch
 * cannot follow it ("Failed to fetch RSC payload" + double request).
 */
export default async function MisTareasLoginPage() {
  return (
    <div className="mx-auto flex min-h-[60vh] max-w-md flex-col justify-center">
      <AppleCard className="gap-6">
        <AppleCardHeader className="flex-col items-start gap-2">
          <AppleCardTitle className="text-xl">Mis tareas</AppleCardTitle>
          <AppleCardDescription>
            Ingresá con tu cuenta de Google Workspace (@grupokelsoft.com) para ver las tareas que te asignaron hoy.
          </AppleCardDescription>
        </AppleCardHeader>

        <Button render={<a href="/api/auth/google" />} size="lg" className="w-full">
          <LogInIcon className="size-4" aria-hidden />
          Continuar con Google
        </Button>

        <p className="text-center text-xs text-muted-foreground">
          Solo se permite el dominio grupokelsoft.com. Cada día, la sesión vence a las 09:00.
        </p>
      </AppleCard>
    </div>
  )
}
