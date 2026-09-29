import { SmartphoneIcon } from "lucide-react"

export const metadata = {
  title: "Dispositivo no soportado",
}

export const dynamic = "force-static"

/**
 * Página del bloqueo de dispositivos (spec 2026-09, solo área de persona):
 * Mis tareas solo funciona en compu. Es pública y exenta del propio bloqueo
 * (ver proxy.ts). Sin sesión, sin datos, sin navegación — solo el error.
 */
export default function DispositivoNoSoportadoPage() {
  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-md flex-col items-center justify-center gap-4 px-6 text-center">
      <span className="flex size-14 items-center justify-center rounded-2xl bg-destructive/10 text-destructive">
        <SmartphoneIcon className="size-7" aria-hidden />
      </span>
      <h1 className="text-xl font-semibold tracking-tight text-foreground">
        Dispositivo no soportado
      </h1>
      <p className="text-sm leading-relaxed text-muted-foreground">
        Mis tareas solo funciona desde una computadora. Ingresá desde tu PC
        con tu cuenta de Google.
      </p>
    </div>
  )
}
