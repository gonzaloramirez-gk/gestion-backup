import { notFound } from "next/navigation"

import { listPeople } from "@/lib/db/repos/people"
import { PersonSimulator } from "./person-simulator"

export const dynamic = "force-dynamic"

export const metadata = {
  title: "Simular persona · Dev",
}

/**
 * /dev/simulate — DEV-ONLY picker to enter Mis tareas as any person, without
 * Google OAuth. Guarded against production (404), same as
 * /api/auth/dev/login. Each entry links to the dev-login route, which sets
 * the person_session cookie and 303s to /mis-tareas.
 */
export default async function DevSimulatePage() {
  if (process.env.NODE_ENV === "production") notFound()

  const people = await listPeople()
  return (
    <PersonSimulator
      people={people.map((person) => ({
        id: person.id,
        name: person.displayName,
        email: person.googleEmail,
      }))}
    />
  )
}
