# Apercibimientos (registro disciplinario, no time_off)

Feature: carga y consulta de apercibimientos — un escalón por debajo de la sanción, como registro propio (no ausencia).
Branch: `feat/apercibimientos` · Delivery: single-pr · Runner: `node --import tsx --test --test-force-exit`

## Specs

- **S1** El apercibimiento es un registro propio, NO un `time_off`: tabla nueva `reprimands`, no descuenta ausencia, no bloquea asignación de tareas ni guardias.
- **S2** Campos: persona, una sola fecha (`date`, la "fecha de inicio"; sin fecha de fin), motivo, quién lo cargó (`created_by`) y `created_at`.
- **S3** El supervisor carga desde `/calendar` (elige miembro) y desde la vista dinámica del miembro (`/members/[id]`).
- **S4** El PM carga SOLO desde la vista dinámica del matcheador (`/pm/matcheadores/[personId]`).
- **S5** Super y PM ven el histórico de apercibimientos en la vista dinámica de la persona.
- **S6** El registro es persona-scoped (`people.id`): sigue a la persona en todas sus células y para el PM.
- **S7** Motivo obligatorio (≤500 caracteres) y fecha ISO válida; validación pura y testeable, mensajes en español.

## Tasks

- [x] T1 · Migración `117_reprimands.sql` + `schema.ts` + repo (`insertReprimand`, `listReprimandsByPersonIds`) — S1, S2, S6
- [x] T2 · Dominio (`lib/domain/reprimands.ts`) + servicio (`lib/services/reprimands.ts`) — S2, S6, S7
- [x] T3 · Server action del supervisor + ruta PM `/api/pm/apercibimientos` — S3, S4
- [x] T4 · UI supervisor: card en `/calendar` y bloque en `/members/[id]` — S3, S5
- [x] T5 · UI PM: bloque + form en `/pm/matcheadores/[personId]` — S4, S5
- [x] T6 · Tests offline (temp libsql) — S1..S7
- [x] T7 · Docs (`docs/architecture.md`) + memoria Engram — S5

## Log

- **L1** (usuario): "viste que tenemos sanciones para cargar, ahora quiero cargar apercebimientos, que es un escalon por debajo de sancion, que cada super/pm pueda cargar desde calendario"
- **L2** (usuario): "estos apercebimientos no son time_off, pero si es un registro a dejar"
- **L3** (usuario, respuesta a la pregunta de visibilidad): "Se carga desde calendario y tambien desde la vista dinamica de cada usuario. members/b9047093-12e2-49af-afbd-2bcd8e16e9bb ese por ejemplo. y los registros de los apercebimientos se tienen qeu visualziar en su vista dinamica, tanto super como pm. ambos pueden cargarle tambien. el pm solo desde su vista dinamica, el super de vista dinamica de ese usuario y/0 calendario, si con fecha de inicio sin fecha de fin necesaria si es apercibimiento"
- **D1** El primer borrador (tipo `time_off` nuevo) queda descartado por L2. Se pasa a tabla propia person-scoped y se deja `time_off` intacto (menos superficie, sin migración de CHECK).
- **D2** "Vista dinámica" = `/members/[id]` (supervisor) y `/pm/matcheadores/[personId]` (PM).
- **D3** Sin efecto operativo: no se suma a `assertNoneSanctioned`, `listSanctionsCovering`, badges de guardias ni daily-tasks. Un test lo fija (S1).
- **V1** (evidencia) `node --import tsx --test --test-force-exit tests/reprimands.test.ts`: tests 9 / pass 9 / fail 0.
- **V2** (evidencia) `npx tsc --noEmit`: sin salida (OK). `npx eslint` sobre los archivos nuevos/tocados: sin salida (OK). `npm run build`: OK (todas las rutas compilan).
- **V3** (evidencia) Suite completa: tests 2549 / pass 2541 / fail 6. Los 6 fallos son ajenos a la feature: `employee-late-warning-safety`, `sheets-ingest-row-number` y `task-sheets-repair-convergence` fallan igual en `main` (verificado con stash); `captcha-public-*` y `slack-notifications` fallan por red/entorno y pasan en aislamiento.
- **C1** commit `c76e14f` — `feat(apercibimientos): registro propio con carga de super y PM`.
- **V4** (verificador independiente sobre `bbd373a..c76e14f`): **sin blockers**; S1..S7 cumplen. Probes propios del verificador commiteados como `tests/reprimands-verifier.test.ts` (tests 6 / pass 6): esquema exacto sin fecha de fin, migración aplicada, `time_off` intacto + guards limpios, una fila leída desde dos células y desde el PM, mensajes exactos y 400 antes de la auth.
- **Advisories del verificador** (reproducidos, sin corrección): (a) `createReprimandAction` no chequea rol — preexistente en `requestTimeOffAction` y hoy inalcanzable porque un PM no posee `members`; (b) la ruta PM devuelve cualquier error del servicio como 404 (el baseline `sanciones` deja explotar); (c) un miembro sin `person_id` no puede recibir apercibimiento (error claro); (d) el select del form arranca vacío a propósito (evita cargarle a la persona equivocada); (e) `parseApercibimientoInput` trata `[]` como objeto, igual que el baseline.
- **No verificado**: render HTTP con sesión real (sin dev server) y el happy path 201 de la ruta PM (`requirePm()` necesita request scope).
- **D4** Desvío del test-first: los tests se escribieron después del código (no hay evidencia RED observada). Queda anotado como deuda de proceso, no como verificación inventada.
- **Pendiente** (no pedido): borrar/editar un apercibimiento cargado por error. Hoy el registro no tiene delete; si hace falta, se agrega con autorización por tenant/persona.
