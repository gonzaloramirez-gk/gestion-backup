import { redirect } from "next/navigation"

import { requirePm } from "@/lib/auth-guard"

export const metadata = {
  title: "Tarea",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  params: Promise<{ userId: string; taskId: string }>
}

/**
 * Tasks are central now: the PM task detail is the SAME page supervisors
 * use (/tasks/[taskId], read-only for the PM). This legacy route just
 * redirects — single implementation, no duplicated views.
 */
export default async function PmTaskDetailPage({ params }: Props) {
  const { taskId } = await params
  await requirePm()
  redirect(`/tasks/${taskId}`)
}
