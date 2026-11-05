# Guardias: ventana multi-día (sáb 7 → mar 10 nov 2026)

Feature de la rama `main` (worktree `fix-main`). Runner: `npm test` (`node --import tsx --test`).
Delivery: commits work-unit sobre `main` + push a `kelsoft` y `origin` (práctica del repo).

## Specs

- **S1.** La ventana de este pedido tiene **4 días**: sábado 7, domingo 8, lunes 9 y martes 10 de noviembre de 2026, en ese orden. El armado y los candidatos muestran esos cuatro días.
- **S2.** Disponibilidad por emoji de la encuesta: `:large_yellow_circle:` sábado, `:large_orange_circle:` domingo, `:large_blue_circle:` lunes, `:white_circle:` martes, `:red_circle:` ningún día. Textual del pedido: "Reaccionen a este mensaje con los emojis correspondientes a los días en los que puedan trabajar. Pueden seleccionar más de un día."
- **S3.** Horario `9 a 13 hs` (etiqueta; no cambia cálculos).
- **S4.** Los candidatos de cada día se filtran por la disponibilidad de ESE día (una persona puede estar disponible en varios).
- **S5.** El parser lee las fechas del texto de la encuesta ("Este Sabado 7, Domingo 8, lunes 9 y Martes 10 de Noviembre") y las guarda como lista; no adivina "el sábado más cercano".
- **S6.** Los findes normales de 2 días siguen funcionando igual (sin regresiones en armado, drafts, historial ni on-duty).

## Tasks

| ID | Spec | Ruta | Estado |
| --- | --- | --- | --- |
| T1 | S1,S5,S6 | inline | modelo de días: `tuesday` en `AvailabilityDay`/`GuardiasDayKey`, ventana desde lista de fechas, `weekendKey` de 2..5 partes | ✅ |
| T2 | S1 | inline | persistencia: `weekend_polls.days_json` + CHECK de reacciones con `tuesday` (migración 119) | ✅ |
| T3 | S2,S5 | inline | parser: 4 fechas (sáb/dom/lun/mar) + emojis amarillo/naranja/azul/blanco/rojo → `available_days` | ✅ |
| T4 | S1,S4 | inline | board: columna `mar`, pool por día, celdas `mar:i`, on-duty por fecha | ✅ |
| T5 | T1-T4 | inline | verificación del caso exclusivo: ventana, columnas y candidatos por día + no-regresión de otros findes | ✅ |

## Log

- **L1 (2026-11-04, pedido verbatim del usuario)**: "Che quiero una featuer para la rama main sobre las guaridas de findes" + la encuesta del canal matcheador: "Este Sabado 7, Domingo 8, lunes 9 y Martes 10 de Noviembre. Horario 9 a 13 hs" con los emojis "🟡 Sábado / 🟠 Domingo / 🔵 Lunes / ⚪ Martes / 🔴 Ningún día disponible", y "por lo cual, tanto el armado como candidatos hay que poner los dias sabado domingo lunes y martes 7,8,9,10 de noviembre respectivamente".
- **L2 (diagnóstico)**: el modelo actual solo expresa `friday|saturday|sunday|monday` (un único día extra), `weekend_polls` guarda UN `extra_date`, `weekend_poll_reactions.day_choice` tiene CHECK sin `tuesday`, el parser no busca "martes", el legend solo entiende verde/naranja/amarillo, y el board deriva la clave del día comparando fechas (asume vie/lun). Además la última encuesta escaneada (2026-11-03) quedó con `saturday_date = 2026-10-31` (el sábado anterior) y el `weekend_board_state.weekend_key` quedó corrupto (`2026-10-31|2026-11-08|2026-11-09`).

- **L3 (2026-11-04, verificación pedida por el usuario)**: 	ests/guardias-multi-day.test.ts recorre el caso real de punta a punta (texto → días → ventana → columnas sab/dom/lun/mar → candidatos por día) y los contracasos (finde normal = 2 días, feriado lunes = 3). Encontró un bug: alidDaysForCandidate infería el día con date < sábado ? viernes : lunes, así que la columna del martes validaba contra la disponibilidad del lunes; se reemplazó por vailabilityDayOfDate (offset real respecto del sábado).
- **L4 (2026-11-04, UX de Candidatos + verificación del scan)**: ficha del pool = superficie entera arrastrable (se eliminó el grip fijo que reservaba ~20 px), nombre con ont-medium y el ancho restante, columnas de 190 px con scroll horizontal, header sticky con pill de conteo y 'sin reacciones' explícito cuando el día no tiene a nadie. Verificación end-to-end del scan con el texto real de la encuesta (	ests/weekend-poll.test.ts): guarda days_json = [7,8,9,10] y vailable_days con 'tuesday' + dayChoice 'tuesday'. Conclusión: el código del scan está bien; si el martes sigue vacío en producción es porque el scan no corrió con este código (o el worker desplegó un commit anterior): hay que disparar el rescan (botón Actualizar) o esperar la banda automática (mar/mié 9 y 16, jue 9 y 10 ART).
- **L5 (2026-11-05, causa raíz del arrastre al martes)**: 
ormalizeBoardPayload/coerceBoardPayload/dedupeRows construían las filas con un literal {vie,sab,dom,lun} y DESCARTABAN mar al normalizar: el op se aceptaba, la UI lo pintaba optimista y el payload del server volvía sin la celda (sin error ni toast). Ahora las filas se construyen desde LINEUP_DAY_ORDER (owFrom/emptyRow) y weekend-board.emptyPayload incluye mar. Regresión cubierta en 	ests/guardias-board-core.test.ts (place en mar + coerce conserva la celda). Además el toast de bloqueo nombra los días reales ('Solo anotado: martes'), ya no dice 'el feriado'. Candidatos: con 3+ días se renderiza una sección apilada por día (chips a todo el ancho, nombre completo) en vez de columnas de ~150 px.