# Runbook — unificación de licencias (paso a paso)

**Fecha:** 2026-11-16
**Estado:** base de datos lista y aplicada en producción. La carga automática todavía **no** está cableada.

---

## 0. Qué está hecho (no repetir)

**Aplicado en producción:**

- `drizzle/0013_wealthy_toro.sql` — creó `Gestion_supervisores.ausencias_meta` y `Gestion_supervisores.person_platform_links`. Verificado: 93/93 tablas del schema.
- Nada en `auth_custom` ni en `public`. Nada de `DROP`.

**Código listo pero sin usar todavía:**

| Archivo | Qué hace |
|---|---|
| `lib/domain/ausencias.ts` | Guardas: blocklist, 45 días, mapeo de `razon` a `tipo` |
| `lib/db/repos/ausencias.ts` | Publicar (transacción + verificación), listar con badge, baja, rollback |
| `lib/db/migrations/121_ausencias_meta.sql` | Mismas tablas para SQLite/dev |
| `scripts/backfill-platform-links.ts` | Puente de identidad + diagnóstico |
| `scripts/verify-drizzle-tables.ts` | Corregido (`table_schema` hardcodeado) |
| `tests/ausencias-guards.test.ts` | Guardas + DDL |

**Nada de esto se ejecuta solo:** el repositorio no está importado por ninguna action, página ni cron.

---

## Paso 1 — Ver el estado del puente de identidad

```
npx tsx scripts/backfill-platform-links.ts
```

Es **dry-run**: no escribe. Solo cuenta **gente del tracker** (personas con al menos un `members`). El resto —cuentas gmail sueltas, servicios, supervisores— se ignora y no se reporta.

Te muestra:

- profiles activos y cuánta gente del tracker hay
- ya vinculados / a vincular (por `rpc_person_links`, email o nombre)
- cuentas ignoradas (no son del tracker)
- **duplicados**: dos cuentas de la misma persona. Elige la corporativa y descarta la otra.
- **miembros sin persona**: no se pueden vincular hasta crear la persona

Último resultado conocido: 127 profiles, 98 con match, 29 ignorados.

---

## Paso 2 — Escribir los vínculos

```
npx tsx scripts/backfill-platform-links.ts --apply
```

Aplica las tres pasadas: `rpc_person_links`, email y **nombre canónico exacto**. Es idempotente (`on conflict do nothing`) y respeta dos reglas: solo vincula gente del tracker, y una persona = una cuenta (si hay duplicados, elige la corporativa y omite el resto).

Al final imprime cuántos escribió.

---

## Paso 3 — Verificar

```
npx tsx scripts/backfill-platform-links.ts --who="Elias"
npx tsx scripts/backfill-platform-links.ts --who="Fabricio"
```

En cada uno, `person_platform_links` tiene que mostrar 1 fila con el `person_id` correcto (`elias.espinola`, `fabricio.sanabria`).

Y el dry-run del Paso 1 de nuevo: la lista de "sin evidencia" tiene que haber bajado.

---

## Paso 4 — Resolver los que quedan

Solo para cuentas que el dry-run lista como "a vincular" sin evidencia suficiente, o para forzar un vínculo puntual:

```
npx tsx scripts/backfill-platform-links.ts --who="<nombre o email>"
npx tsx scripts/backfill-platform-links.ts --link=<platform_user_id>=<person_id> --apply
```

El `--who` te da los dos ids. El `--link` valida que existan, que el perfil no esté dado de baja y que **la persona sea del tracker** (tenga member). Si no, rechaza.

**Meta:** que el dry-run no muestre pendientes. Las cuentas que no son del tracker no aparecen.

---

## Paso 5 — Probar la proyección en shadow

```
npx tsx scripts/project-ausencias.ts
```

No escribe: calcula y reporta cuántas filas saldrían de cada fuente (vacaciones, PeopleForce, manual) en una ventana de 7 días. `--days=N` cambia la ventana.

Si los números cierran:

```
npx tsx scripts/project-ausencias.ts --live
```

Eso publica de verdad. El script sale con código 1 si alguna fila falló, para que no pase inadvertido.

## Paso 6 — El cron

El job `ausencias` ya está en el tick, corre 1x/día ART **después** de `peopleforce` (así proyecta el espejo fresco). Se controla con una env:

| `AUSENCIAS_MODE` | Efecto |
|---|---|
| sin definir / `shadow` | Calcula y loguea, no escribe |
| `live` | Publica |

Cargala en Vercel y dejá `shadow` hasta ver un par de corridas reales.

## Estado del código

- **Hecho:** proyección de las tres fuentes, reconciliación acotada, enganche en las acciones manuales, job de cron, script manual, **badge en el calendario**, guardas y tests.
- **Badge:** aparece solo en ausencias que ya tocaba publicar (no finalizadas y, para PeopleForce, dentro de la ventana de 7 días). Se lee de la tabla real, así que si alguien borra la fila del otro lado, vuelve solo. Marcado con anillo ámbar y el texto `NO SE CARGÓ EN PLATAFORMA` en la barra.
- **Pendiente:** nada bloqueante. Las filas heredadas se adoptan solas cuando el cron las encuentra idénticas; los solapes parciales quedan marcados para revisión manual.

## Adopción antes del 23/11

El cron corre en `shadow` porque `AUSENCIAS_MODE` no está definida en Vercel. Cuando se pase a `live`, `publishAusencia` resuelve en este orden: actualizar si ya es nuestro, adoptar si existe una fila idéntica, marcar si solapa con otras fechas, insertar si no hay nada.

---

## Rollback (si algo sale mal)

```
psql "$SUPABASE_DB_URL_DIRECT" -f lib/db/rollback/121_ausencias_meta.down.sql
```

Dropea solo las dos tablas nuevas. No toca `people`, `auth_custom` ni `public`.

---

## Referencia

- Plan completo y decisiones: `docs/ausencias-unificacion.md`.
- El badge no es una bandera: se deriva de `LEFT JOIN ausencias_meta → auth_custom.ausencias`.
- Sin vínculo de identidad no se publica: la ausencia queda guardada y marcada.
