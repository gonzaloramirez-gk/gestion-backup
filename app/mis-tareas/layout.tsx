import { LogOutIcon } from "lucide-react"

import { getPersonSession } from "@/lib/auth"
import { getPersonById } from "@/lib/db/repos/people-switch"
import { hasActiveProfile } from "@/lib/db/repos/manual-loads-switch"
import { signOutPersonAction } from "@/lib/actions/person"
import { MisTareasChrome } from "@/components/feature/mis-tareas-chrome"
import { PersonAvatar } from "@/components/feature/person-avatar"
import { isSupervisorsOnly } from "@/lib/wordle/access"

/**
 * Person area shell — Apple-sobrio, dark first.
 * /mis-tareas/wordle es vista única (sin chrome) idéntica al clon; el resto usa greeting + sidebar + footer.
 */
export default async function MisTareasLayout({ children }: { children: React.ReactNode }) {
  const session = await getPersonSession()
  // Without a session we're on the login page: render it bare (its own
  // layout already centers the card).
  if (!session) return <>{children}</>

  const person = session.personId ? await getPersonById(session.personId) : undefined
  const avatar = person?.picture ?? null
  const displayName = person?.displayName ?? "Usuario"
  // Flag de testeo en produccion: con el modo solo-supervisores activo el
  // ítem Wordle desaparece del sidebar de empleados.
  const showWordle = !isSupervisorsOnly()
  // Carga manual: solo para quien tiene perfil (migración 113). El permiso no
  // es un flag aparte — tener fila en manual_load_profiles ES el permiso.
  const showManualLoad = person ? await hasActiveProfile(person.id) : false

  return (
    <MisTareasChrome
      displayName={displayName}
      showWordle={showWordle}
      showManualLoad={showManualLoad}
      avatar={<PersonAvatar name={displayName} picture={avatar} className="size-8 text-xs" />}
      signOut={
        <form action={signOutPersonAction}>
          <button
            type="submit"
            aria-label="Cerrar sesión"
            className="flex size-8 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
          >
            <LogOutIcon className="size-4" aria-hidden />
          </button>
        </form>
      }
    >
      {children}
    </MisTareasChrome>
  )
}
