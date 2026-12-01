# Justificaciones de baches en el dashboard del PM

Feature: vista rápida en `/pm` con la cantidad de justificaciones de baches por supervisor en el rango seleccionado, y modal con el detalle por usuario e iniciativa.

Branch: `kelsoft/main` · Delivery: ask-on-risk

## Specs

- **S1 — Ubicación.** Card nueva en el bento de `/pm`, después del ranking de baches. Título "Justificaciones".
- **S2 — Alcance.** Usa `desde`/`hasta` del filtro del dashboard. Si hay `celula` seleccionada, muestra solo el supervisor de esa célula; si no, todos los supervisores (hoy 7).
- **S3 — Conteo.** Una fila por supervisor, incluyendo los que tienen 0. Cuenta justificaciones **activas** (`status !== 'voided'`); las anuladas no suman y se muestran aparte como "+N anuladas" y en el modal.
- **S4 — Fila.** Nombre del supervisor, célula, cantidad activa, minutos totales y última fecha.
- **S5 — Detalle.** Al hacer clic se abre un modal con el detalle de ese supervisor, reutilizando `JustificationsHistory`: agrupado por usuario, con iniciativa/tarea, fecha, ventana o período, minutos, motivo, link, estado y autor.
- **S6 — Historial completo.** Link "Ver todo" a `/pm/actividad?tab=justificaciones` con el mismo rango.
- **S7 — Permisos.** Solo lectura para el PM. No se toca la escritura de justificaciones.
- **S8 — Datos.** `listHistoryGrouped(desde, hasta)` + `listSupervisorsForPm()` en el server; el cruce se hace con el helper puro `summarizeJustificationsBySupervisor`. Si un autor no está en el listado (usuario borrado o rol cambiado), se agrega igual para no perder justificaciones.

## Decisions

- **D1 — Modal, no acordeón.** El dashboard queda compacto y el detalle se concentra en un supervisor. El acordeón con 7 supervisores y muchas justificaciones haría crecer demasiado la página; además el modal reutiliza el componente existente sin duplicar UI.
- **D2 — Datos ya cargados.** Para esta iteración el detalle viaja en el render del dashboard (una query agrupada). Si el rango crece, se puede pasar a counts + carga diferida en el modal.

## Verification

- `tests/pm-justifications-summary.test.ts`: 4/4 (todos los supervisores, ceros, activas/anuladas, filtro por célula, autores huérfanos, formato de nombre).
- `tsc --noEmit` limpio.
- ESLint limpio en los archivos nuevos/modificados.
- `next build --webpack` OK.
- Commit local en `kelsoft/main` (ver `git log`).
