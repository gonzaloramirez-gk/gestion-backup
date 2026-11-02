# Notificaciones de bache: Slack 15 min + acumulado de 40 min

Feature: verificar y arreglar las notificaciones de bache a supervisores, bajar el umbral de Slack a 15 min y sumar una alerta de bache ACUMULADO (40 min) con el MISMO motor canónico de toda la app.
Branch: `feat/baches-notificaciones` · Delivery: single-pr · Runner: `node --import tsx --test --test-force-exit`

## Specs

- **S1** Diagnóstico con evidencia: revisar el pipeline real (notificaciones persistidas, destinatarios, prefs, emails de Slack) y explicar por qué un supervisor puede no ver el aviso. Dejar observabilidad para producción.
- **S2** Slack por bache cerrado: el DM al supervisor de la célula arranca a los **15 min** (antes 20), para inter e intra.
- **S3** Nueva alerta de **bache acumulado**: cuando la inactividad del día de una persona —el MISMO número de `/members/baches?periodo=personalizado&desde=<hoy>&hasta=<hoy>`, todas las iniciativas— llega a **40 min**, se notifica in-app (`bache-accumulated`) y por Slack al supervisor, con el desglose por iniciativa.
- **S4** Mismo motor: el disparador es `person.netSeconds` de `loadBachesOverview(hoy, hoy, null)` (el overview canónico: bache + exceso, justificados y switches descontados), y el desglose sale de `person.tasks`. Cero matemática paralela sobre entregas o timelines propias.
- **S5** Idempotencia: una vez por persona/día (`bache-acc:{personId}:{date}`); re-corridas del worker no re-notifican.
- **S6** Observabilidad: cada corrida deja un log con celdas/miembros/candidatos/notificados; el detector de planilla deja de ser mudo.

## Tasks

- [x] T1 · Dominio: `SLACK_BACHE_MIN_SECONDS` 15 min, `ACCUMULATED_BACHE_MIN_SECONDS` 40 min, copy del acumulado, tipo `bache-accumulated` (bell + prefs) — S2, S3
- [x] T2 · Servicio: `lib/services/bache-accumulated.ts` (`accumulatedBacheBreakdown` + `detectAccumulatedBache` sobre `loadBachesOverview`) — S3, S4, S5
- [x] T3 · Worker: corrida cada 15 min en ventana + log; log de `detectSheetGaps`; flags en `/health` — S6
- [x] T4 · Tests offline: umbral 15 min, acumulado 40, mismo número que el overview, idempotencia, routing y desglose — S2..S6
- [x] T5 · Docs (`docs/architecture.md`) + memoria — S1

## Log

- **L1** (usuario): "las notificaciones in app/slack a los supervisores sobre baches parece que no anda. que slack sea bache de 15 minutos y avise o una nueva que avise si tiene acumulado en una iniciativa o en el conjunto de iniciativas del dia que tiene 40 minutos. pero verifica porque a los supervisores no le esta notificando. tal vez algo con el supabase o eso? acordate siempre el mismo motor de baches que toda la aplicacion entera"
- **D1** (diagnóstico, snapshot `data/tracker.db`, último write 2026-10-28 17:43 UTC): el pipeline SÍ persistió avisos — 4.488 `gap` (3.722 de planilla + 766 de plataforma), con filas por supervisor (`user-diego-martin-ortino`, `user-iara-aguilar`, …) y por rol PM; los 7 supervisores tienen `slack_email` cargado y prefs default ON (`user-gonza {"*":{}}`, `user-iara` solo apaga reuniones/vacaciones). Los últimos `gap` son 2026-10-28T17:35 (fin del snapshot).
- **D2** (corregido por el verificador independiente) El gate de Slack era **20 min**, pero eso NO explica el silencio reportado: en el último día del snapshot ya había gaps ≥20 min dirigidos a supervisores con `slack_email` (1682 s a `user-antonella-rossi`, 1519 s a `user-iara-aguilar`), que debían haber mandado DM. Los avisos in-app sí se persistieron; la BD no registra entregas de Slack. Causas probables a confirmar en producción: worker sin `SLACK_BOT_TOKEN`, falta del scope `users:read.email` / `users.lookupByEmail`, o worker caído después del 2026-10-28. S6 (`/health` + logs) es la herramienta para distinguirlas.
- **D3** No existía ninguna alerta de acumulado: solo avisos por ventana individual (S3).
- **D4** No verificable desde el snapshot: si el worker dejó de correr después de 2026-10-28 (el archivo termina ahí). S6 deja logs por corrida para confirmarlo en producción.
- **L2** (usuario): "tal vez podes reutilizar el conteo por dia de la inactividad de los usuarios que se usa ya en members/baches … que filtra todos los de hoy de cualquier iniciativa. si pasa los 40 min que le avise al supervisor."
- **D5** El acumulado usa `loadBachesOverview(hoy, hoy, null)` y dispara con `person.netSeconds` (la columna que muestra `/members/baches`), no la timeline unificada del live. El detector vive en `lib/services/bache-accumulated.ts` para no crear el ciclo `seguimiento ↔ baches-overview`.
- **V1** (evidencia) `node --import tsx --test --test-force-exit tests/bache-accumulated.test.ts`: tests 6 / pass 6. Incluye el mismo número que el overview (59 min), borde 20 min, idempotencia y fecha distinta.
- **V2** (evidencia) `npx tsc --noEmit` OK; `npx eslint` OK (solo warnings preexistentes de `task-sheets.ts`); `npm run build` OK.
- **V3** (evidencia) suite relacionada (baches, notificaciones, overview, detectores, ingest): tests 179 / pass 179 / fail 0.
- **V4** (evidencia) `tests/task-sheets-detectors.test.ts` actualizado al gate de 15 min (12 min sin DM, 15 exactos con DM). `tests/ingest-jobs.test.ts` es flaky por el cierre del server (pasó 12/12 en la re-corrida), no por este cambio.
- **V5** (verificador independiente sobre `affa26f..e414a34`): S2..S6 **cumplen**; 1 **blocker en S1**: D2 era falso (el snapshot ya tenía gaps ≥20 min con destinatarios que tienen `slack_email`, así que bajar el gate no explica el silencio). Corregido D2 + la entrada de arquitectura; la causa real queda a confirmar con `/health` y logs. Advisories corregidos: comentarios "20/25 min" en `task-sheets.ts`/`seguimiento.ts` y emails de Slack que ahora salen de TODAS las células de la persona (coinciden con el routing in-app). Advisories aceptados: el DM solo sale en la primera materialización (`created > 0`, mismo patrón que los otros detectores) y el overview de hoy corre cada 15 min (costo equivalente a un render de `/members/baches`).
- **V6** (evidencia) probes del verificador commiteados: `tests/regression-bache-accumulated.test.ts` (13: bordes 899/900 en ambos detectores, acumulado 2399/2400, suma multi-iniciativa, justificados y switches descontados, idempotencia, routing) + `tests/regression-health-notifications.test.ts` (1). `node --import tsx --test --test-force-exit` sobre los 14 archivos relacionados: tests 181 / pass 181 / fail 0.
- **S7** (pedido usuario) El **mail** de bache sale SOLO a usuarios `role='supervisor'` con `slack_email` cargado; la PM recibe únicamente el aviso in-app por rol. Los tres emisores (`detectSheetGaps`, `detectSupabaseLongGaps`, `detectAccumulatedBache`) resuelven destinatarios con `listSupervisorsByCelula` (`WHERE role='supervisor' AND celula=?`) y filtran email vacío; el acumulado además chequea `role` explícito.
- **V7** (evidencia) tests: `la PM de la célula no recibe DM aunque tenga email cargado` (planilla) y `la PM con email cargado recibe in-app pero NUNCA mail` (acumulado). Suites: 47/47 pass.
- **Pendiente** (no pedido): el aviso de acumulado corre en el worker; si el worker está caído no hay alertas. Los logs `[bache-acc]`, `[sheet-gaps]` y `GET /health` (`notifications.enabled/slack/supabase/inWorkWindow`) permiten confirmarlo en producción.
