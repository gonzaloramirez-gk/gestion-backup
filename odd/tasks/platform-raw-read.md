# Leer el crudo de la plataforma sin copiarlo

Objetivo: que el tracker lea las entregas **directo de la RPC de la plataforma**
(por iniciativa y por rango de días) y **no guarde el crudo** en su schema.
El comportamiento debe ser idéntico al actual. Solo desaparece
`initiative_deliveries`; los agregados (`initiative_delivery_daily`, proyección,
métricas, baches) se mantienen porque consultarlos es más barato.

Branch: `migrations-supabase` · Runner: `npx tsx tests/*.test.ts` + `tsc`.

## Specs

- S1: `"Gestion_supervisores".platform_deliveries(uuid, date, date)` lee de
  `public.get_task_times_from_schema` día por día, sin escribir nada.
- S2: El camino de lectura (baches, seguimiento, analytics, preload de matches)
  devuelve exactamente las mismas filas y en el mismo orden que hoy.
- S3: El recálculo de agregados usa la misma función de fold (`foldDeliveryDaily`,
  `foldDeliveryGapStats`, `buildProjectionChunks`, `buildSupabaseExcessBuckets`),
  alimentada por la RPC en vez de la tabla.
- S4: El sync deja de insertar filas crudas y solo escribe agregados.
- S5: `initiative_deliveries` se elimina del schema y de la copia de datos.
- S6: `verify-data-parity` ya no compara la tabla eliminada y sigue verificando
  el resto.

## Tasks

- T1 · extraer la normalización pura (`stableTaskEventId`, `normalizeDeliveredTaskRow`) a `lib/domain/platform-delivery.ts`; `supabase-sync` reexporta. — hecho
- T2 · `lib/db/repos/platform-deliveries-drizzle.ts`: leer la función y devolver `RawDeliveryRow[]`. — hecho
- T3 · `readRawRows` de la proyección usa T2 (mismo fold). — hecho
- T4 · `listDeliveriesBy*` y `preloadRpcMatches`/`listDeliveryActorUsernames` usan la proyección y el agregado diario. — hecho
- T5 · el sync deja de insertar crudo; escribe solo agregados. — hecho
- T6 · quitar la tabla del schema + migración `0008`; copia, slices y paridad ajustados. — hecho
- T7 · `tsc` + suite + prueba de un día real. — `tsc` y tests verdes; la prueba con datos reales queda para la ventana.

## Log

- L1 (2026-11-04): pedido del usuario. "Que lea el crudo, pero que este crudo no
  se guarde otra vez, que lea directo de supabase de la rpc, de cada iniciativa,
  y no guardemos nosotros en nuestro schema. Comportamiento exactamente igual,
  solo con una tabla de crudo menos. `initiative_delivery_daily` se puede
  optimizar."
- L2 (2026-11-04): implementado. La lectura de días/rangos pasa a la PROYECCIÓN
  (la misma que ya usaba el camino libsql en producción), y el recálculo de
  agregados se alimenta de la RPC. El sync ya no inserta crudo: recalcula los
  agregados de los días con filas nuevas usando TODAS las filas de esos días.
  `initiative_deliveries` se eliminó del schema; la migración `0008_dazzling_wong`
  la dropea. Ajustes: `TABLE_NAMES`, spec de copia, slice-03/04 y los tripwires
  de paridad/namespace (allowlist documentado para la tabla libsql-only).
- L3 (2026-11-04): consolidación pedida (1-4).
  1. Se dropean `initiative_delivery_hourly` y `task_progress` (0 referencias).
  2. `scripts/purge-retired-sheets.ts` (dry-run por defecto, `--apply`) para
     borrar las planillas retiradas y sus filas; conserva Shipping e IgnaWeb.
  3. `initiative_daily_gap_stats` se fusionó en `initiative_delivery_daily`
     (misma PK): columnas `bache_seconds`/`bache_count`. Un write y cero joins.
  4. `initiative_delivery_daily_meta` y `initiative_delivery_projection_dirty`
     se eliminan; `computed_at` en la fila diaria reemplaza el bookkeeping. La
     proyección se recalcula por el sync para los días con filas nuevas.
  Migración `0010_dark_genesis` (drops + columnas). La copia recalcula los
  baches desde la proyección al final, porque la tabla diaria de libsql no
  tiene esas columnas. Verificado: `tsc`, tripwires, `db:check` y `db:drift`.
