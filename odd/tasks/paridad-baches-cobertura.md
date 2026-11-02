# Feature: paridad baches PM ↔ supervisor (cobertura prorrateada + captcha)

Objetivo: que PM y supervisor vean los MISMOS baches y minutos para la misma persona/día/iniciativa. Una sola base de cálculo, una sola regla de cobertura, captcha como fuente de primer nivel sin sesgar el resto.
Branch: `feat/paridad-baches-cobertura`. Runner: `node --import tsx --test --test-force-exit`. Delivery: work-unit commits.

## Specs

- **S1** Una sola base de cálculo para baches: toda ventana (planilla o plataforma) pasa por el mismo predicado de cobertura y por la misma resta de segundos. Sin lógica duplicada por superficie.
- **S2** Captcha es fuente de cobertura de primer nivel en AMBOS motores (PM overview y seguimiento). Se reusa `loadCaptchaWorkByPersonByDate` (sesiones ≥600 s, puente ≤120 s, label "Captcha"). Sin match de identidad no hay cobertura.
- **S3** Cobertura PRORRATEADA por solape real de interiores (decisión usuario 2026-10-20; supersede "sin prorrateo" del fix Mailén 2026-09-28). Una sesión de 15 min dentro de un bache de 92 min resta 15 min, no 92.
- **S4** Identidad de ventana estable: `date|from|to` del padre no cambia (anclas `gapJustificationKey`, migraciones 065/083). `seconds` = neto NO cubierto; el tramo cubierto viaja como switch propio con su ventana real y sus segundos. `pieces` = tramos no cubiertos.
- **S5** Un remanente parcial ≥10 min sigue siendo bache justificable en el supervisor y en el PM (mismo número en ambos).
- **S6** Captcha sin vínculo de identidad no se descarta en silencio: se reporta como unmatched (fuera de esta tarea: se mantiene el comportamiento actual documentado, solo se verifica que no cubre a nadie).
- **S7** Unidades: planilla en strings ART naive; plataforma y captcha en UTC ms/epoch. Toda comparación pasa por `secondsOfDay` / `msToArtDaySeconds` / `artDateMidnightMs`. Solape estricto de interiores; solapes unidos antes de restar.
- **S8** Invariantes: `header.pendientes = baches + exceso + fuera`; una ventana partida sigue siendo UN bache (parentKey); `pendingBache + pendingExcess = netSeconds`.

## Tasks

- [x] **T1** Primitiva pura `lib/domain/coverage.ts` (`splitRangeByCoverage` / `coverageSecondsOf`) + `tests/coverage-prorating.test.ts`. (inline)
- [x] **T2** `unionCoverage` (nombres + segundos + partes) en `lib/domain/seguimiento.ts`; `unionCoverNames` como wrapper.
- [x] **T3** `buildDayTimeline`/`buildNetGaps`: prorrateo por pieza, `coverageHits` + switches de los tramos cubiertos, `seconds`/`pieces` reducidos, totales por segundos reales.
- [x] **T4** `buildSingleModalGaps`: cobertura = server switches + `externalWork`; sin drop del hueco entero; switches de los tramos cubiertos.
- [x] **T5** PM overview (`baches-overview.ts`): captcha en el mapa de cobertura de plataforma + prorrateo de baches de plataforma y planilla; tramos cubiertos a switches.
- [x] **T6** Supervisor server (`pm-dashboard-core.ts`): captcha + otros schemas al canónico; prorrateo en los paths plataforma y planilla.
- [x] **T7** Reporte canónico (`bache-summary.ts` `splitByCoverage` + `seguimiento.ts` `coverOf`): cobertura con segundos, remanente y switch.
- [x] **T8** Tests de paridad (`tests/baches-captcha-parity.test.ts`) + actualización de los tests "sin prorrateo" + `docs/architecture.md`.
- [ ] **T9** Verificación: focused + suite + `tsc` + `eslint`.

## Log

- **L1** (usuario, 2026-10-20) "En data esta un snapshot de la base local de hoy, y hay un error de consistencia... El usuario si tuvo esa inactividad, la que ve el pm. pero el supervisor no ve lo msimo del pm. Siempre tiene que verse igual para ambos todo lo referido a baches, todo de un mismo motor, baches y timeline similares... Mi hipotesis es que se esta sesgando algo por el tiempo de captcha".
- **L2** (usuario, 2026-10-20) "necesito fixearlo y que todo sea consistente y vean bien los datos, que captcha no sesge lo demas". Autoriza implementación + limpieza del worktree viejo.
- **L3** (evidencia) Caso 2026-10-20, Search 1P Legacy, person `maria.del.carmen.nicole.fernandez`: delivery 6441 s (15:25:20→17:12:41 ART) → self 5541 s (92′). Captcha: UNA sesión 15:44→15:59 (11 tareas, 15′) y nada después de 16:00. Supervisor borraba los 92′ (incluido 16:15→17:12) por solape de 15′.
- **L4** (causa) Captcha se inyecta solo en `lib/services/seguimiento.ts:442,503`; `lib/services/baches-overview.ts:671-704` nunca lo carga. `unionCoverNames` (`lib/domain/seguimiento.ts:1665-1685`) descarta el hueco padre entero por cualquier solape.
- **L5** (worktree) `git worktree prune` removió `seguimiento-sin-sheeturl` (gitdir inexistente, sin directorio).
- **L6** (implementación, commit `fde237b`) Motor único: `lib/domain/coverage.ts` + `unionCoverage` + `buildNetGaps.coverage`/`coverageHits`; timeline, diálogo, overview, supervisor server y reporte prorratean. Captcha al mapa de plataforma en PM y supervisor. Tests: `coverage-prorating` 11/11, `baches-captcha-parity` 5/5, `bache-cross-surface-parity` 23/23, `bache-summary`/`baches-canonical` verdes.
- **L7** (caso 2026-10-20, post-fix) Supervisor y PM: bache self 4671 s (78′) + switch Captcha 870 s (14.5′); el tramo 16:15→17:12:41 (≈58′) queda como bache. Antes: PM 5541 s / supervisor 0 s.
- **L8** (ajustes de forma, commits `a60d539`/`7e68ab1`) Un switch por ventana padre con la SUMA real de sus tramos cubiertos (envolvente), no decenas de micro-switches. Un hueco inter parcialmente cubierto conserva UN remanente por tramo post-pausa (no se fragmenta en micros que el piso de 10′ descartaría). Remanentes parciales <10′ se descartan del bache (misma regla en overview, diálogo y reporte). Tests de cobertura/paridad actualizados al prorrateo.
- **L9** (commit `64131fb`) `BacheSwitchWindow.parts`: el server manda los tramos EXACTOS y la envolvente `from/to` queda solo para display. El diálogo prorratea con `parts` (no con la envolvente) para no sobre-cubrir huecos intermedios; test de regresión del envelope.
