"use client"

import { useState } from "react"

import { TaskForm } from "@/components/feature/task-form"
import { TaskItemActions } from "@/components/feature/task-item"
import type { Task, TaskSheetMember } from "@/lib/domain"

/**
 * Barra de acciones de la iniciativa SHEETS seleccionada en /seguimiento:
 * Editar (TaskForm precargado, reemplaza la barra) + Archivar con
 * confirmación — la MISMA lógica y diálogos que la fila de listado
 * (TaskItemActions). Archivar corta el sync del worker; el historial queda.
 * Las Supabase-puras se gestionan en su propia fila (`SupabaseInitiativeRow`:
 * editar tolerancia + archivar/desarchivar sobre el catálogo 085).
 */
export function InitiativeActions({
  task,
  members,
  taskSheetMembers,
}: {
  task: Task
  /** Form select options: own members ∪ already-linked (edit prefill). */
  members: Array<{ id: string; name: string }>
  /** Member mapping for the sheet (edit prefill). */
  taskSheetMembers?: TaskSheetMember[]
}) {
  const [editing, setEditing] = useState(false)

  if (editing) {
    return (
      <div className="rounded-2xl bg-muted/40 p-4">
        <TaskForm task={task} members={members} taskSheetMembers={taskSheetMembers} onClose={() => setEditing(false)} />
      </div>
    )
  }

  return (
    <div className="flex flex-wrap justify-end">
      <TaskItemActions
        task={task}
        members={members}
        taskSheetMembers={taskSheetMembers}
        variant="text"
        showDelete={false}
        onEdit={() => setEditing(true)}
      />
    </div>
  )
}
