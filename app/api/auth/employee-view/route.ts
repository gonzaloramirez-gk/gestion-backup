/**
 * GET /api/auth/employee-view — abre la vista de empleado (/mis-tareas) para
 * un staff que además tiene una persona vinculada con su mismo email.
 *
 * No cambia el login de staff: la sesión `session` sigue viva y se agrega
 * `person_session` para que el proxy y el shell de /mis-tareas lo reconozcan.
 * No crea login_log ni efectos de asistencia: es un "ver como empleado", no
 * un segundo ingreso. La persona se resuelve por el email canónico del staff
 * (profiles.email vía users.username) contra profiles.email/google_email.
 */
import { NextResponse } from "next/server"

import {
  createPersonSessionToken,
  getCurrentUserId,
  PERSON_SESSION_COOKIE,
} from "@/lib/auth"
import { getPersonByEmail } from "@/lib/db/repos/people-switch"
import { getUserById } from "@/lib/db/repos/users-switch"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function GET(request: Request): Promise<Response> {
  const userId = await getCurrentUserId()
  if (!userId) return NextResponse.redirect(new URL("/login", request.url))

  const user = await getUserById(userId)
  if (!user) return NextResponse.redirect(new URL("/login", request.url))

  const person = await getPersonByEmail(user.username)
  if (!person) return NextResponse.redirect(new URL("/", request.url))

  const token = await createPersonSessionToken(person.id, new Date().toISOString())
  const response = NextResponse.redirect(new URL("/mis-tareas", request.url))
  response.cookies.set(PERSON_SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
  })
  return response
}
