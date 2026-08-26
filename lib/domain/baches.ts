/**
 * Reglas de negocio de baches. Viven en dominio para que UI, service y
 * sync compartan los mismos números sin arrastrar node:fs al cliente.
 *
 * Definición (acordada con el usuario 2026-08-25): un bache es una
 * desconexión de AL MENOS 10 minutos entre una tarea y la siguiente — los
 * gaps de 2-3 minutos son el ritmo normal de trabajo (lo que lleva hacer
 * una tarea), no un bache.
 */
export const BACHE_MIN_MINUTES = 10
export const BACHE_MIN_SECONDS = BACHE_MIN_MINUTES * 60

/**
 * Umbral de "bache largo": una jornada (miembro-día) cuyo tiempo inactivo
 * acumulado lo alcanza cuenta como bache largo.
 */
export const LONG_BACHE_MINUTES = 30
