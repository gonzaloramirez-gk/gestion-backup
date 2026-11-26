import { LogInIcon } from "lucide-react"

import { getDbDriver } from "@/lib/db/driver"
import { LoginForm } from "./login-form"

export const dynamic = "force-dynamic"

/**
 * Puerta única del tracker (2026-11-26).
 *
 * Producción (Supabase): la identidad vive en `auth_custom.profiles` y se
 * entra con Google corporativo. No hay usuario ni clave.
 * Local/dev (libsql): no existe `auth_custom`, así que se mantiene el login
 * legacy con usuario y clave para poder correr la app sin la base de la
 * plataforma.
 */
export default function LoginPage() {
  const googleOnly = getDbDriver() === "supabase"

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-4">
      <div className="w-full max-w-sm space-y-5">
        <div className="text-center">
          <h1 className="text-xl font-semibold text-foreground">Iniciar sesión</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {googleOnly ? "Entrá con tu cuenta corporativa de Google" : "Panel de seguimiento"}
          </p>
        </div>

        {googleOnly ? (
          <>
            <a
              href="/api/auth/google"
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-foreground px-4 py-2.5 text-sm font-medium text-background transition hover:opacity-90"
            >
              <LogInIcon className="size-4" aria-hidden />
              Continuar con Google
            </a>
            <p className="text-center text-xs text-muted-foreground">
              Solo cuentas @grupokelsoft.com
            </p>
          </>
        ) : (
          <LoginForm />
        )}
      </div>
    </div>
  )
}
