"use server"

/**
 * Person area actions (/mis-tareas). Everything here must be an async
 * export (Next 16 rule — non-async exports break at build time).
 */
import { redirect } from "next/navigation"

import { destroyPersonSession } from "@/lib/auth"

/** Sign the person out and land them on the Google login page. */
export async function signOutPersonAction(): Promise<void> {
  await destroyPersonSession()
  redirect("/mis-tareas/login")
}
