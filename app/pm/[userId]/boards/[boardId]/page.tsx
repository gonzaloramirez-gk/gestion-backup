import { notFound } from "next/navigation"

import { BoardEditor } from "@/components/feature/board-editor"
import { requirePm } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users-switch"
import { getBoardWithScene } from "@/lib/services/boards"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  params: Promise<{ userId: string; boardId: string }>
}

/**
 * PM read-only board viewer: opens the supervisor's Excalidraw scene with
 * viewModeEnabled — the PM sees the whiteboard but can never persist edits
 * (BoardEditor readOnly disables autosave and Mermaid).
 */
export default async function PmBoardViewerPage({ params }: Props) {
  await requirePm()
  const { userId, boardId } = await params

  const supervisor = await getUserById(userId)
  if (!supervisor || supervisor.role !== "supervisor") notFound()

  const board = await getBoardWithScene(userId, boardId)
  if (!board) notFound()

  // Fixed full-bleed container: same layout contract as /boards/[id].
  return (
    <div className="fixed inset-x-0 bottom-0 top-[3.25rem] z-0 px-4 pb-4 sm:px-6 lg:px-8">
      <BoardEditor
        boardId={board.id}
        boardName={board.name}
        initialScene={board.scene}
        readOnly
        backHref={`/pm/${userId}`}
      />
    </div>
  )
}
