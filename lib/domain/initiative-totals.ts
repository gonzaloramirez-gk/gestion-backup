/**
 * Agregado de tareas a nivel iniciativa — puro y client-safe (sin BD ni
 * node:fs): total de tareas y promedio por usuario sobre las filas de
 * métricas ya resueltas (`tasksDone` por usuario). Lo consumen la vista
 * (`BachesInitiativeMetrics`, client component) y el servicio
 * (`lib/services/baches-metrics.ts`, que lo re-exporta) sin arrastrar el
 * resto del servicio al bundle del cliente.
 */

/** Mínimo que el agregado necesita de cada fila de usuario. */
export type InitiativeTaskCount = Pick<{ tasksDone: number }, "tasksDone">;

/**
 * Total de tareas y promedio por usuario de UNA iniciativa: `totalTasks` =
 * suma de `tasksDone`, `avgPerUser` = total / cantidad de usuarios (0 sin
 * usuarios, sin dividir por cero).
 */
export function initiativeTaskTotals(
  users: ReadonlyArray<InitiativeTaskCount>,
): { totalTasks: number; avgPerUser: number } {
  const totalTasks = users.reduce((sum, user) => sum + Math.max(0, user.tasksDone), 0);
  if (users.length === 0) return { totalTasks: 0, avgPerUser: 0 };
  return { totalTasks, avgPerUser: totalTasks / users.length };
}

/**
 * Label del encabezado del grupo ("8 tareas en total · 4 promedio por
 * usuario"): entero sin decimales, fraccionario con 1 decimal.
 */
export function formatInitiativeTaskSummary(users: ReadonlyArray<InitiativeTaskCount>): string {
  const { totalTasks, avgPerUser } = initiativeTaskTotals(users);
  const avg = Number.isInteger(avgPerUser) ? String(avgPerUser) : avgPerUser.toFixed(1);
  return `${totalTasks} ${totalTasks === 1 ? "tarea" : "tareas"} en total · ${avg} promedio por usuario`;
}
