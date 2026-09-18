import { ProfileForm } from "@/components/feature/profile-form"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users-switch"
import { listCelulas } from "@/lib/db/repos/people-switch"

export const metadata = {
  title: "Perfil",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export default async function ProfilePage() {
  const userId = await requireAuth()
  const [user, celulas] = await Promise.all([getUserById(userId), listCelulas()])

  return (
    <ProfileForm
      username={user?.username ?? "Usuario"}
      role={user?.role ?? "supervisor"}
      initialCelula={user?.celula ?? ""}
      initialSlackEmail={user?.slackEmail ?? ""}
      celulas={celulas}
    />
  )
}
