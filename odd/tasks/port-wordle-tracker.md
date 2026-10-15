# Feature: port-wordle-tracker

## Objetivo
Portar el Wordle interno (`wordle-react-clone`) para que viva DENTRO del Tracker como parte del área `/mis-tareas`: front reescrito a Next.js 16 / React 19, backend migrado, sobre una **base de datos separada** y con la **identidad unificada** (sesión Google del tracker). El wordle viejo sigue corriendo intacto hasta que el nuevo esté listo; recién ahí se corta.
Branch: `feature/wordle` · Test runner: `node --import tsx --test --test-force-exit "tests/**/*.test.ts"` · Delivery: `ask-on-risk` (forecast >>400 líneas → encadenar antes del próximo commit).

## Problema / por qué
- El Wordle hoy es una app **independiente** (Vite + React 18 + Router 7, 12 endpoints serverless, su propia DB Turso, auth por allowlist de email). Meterlo "en el sidebar" no es arrastrar una carpeta: es portar una app de tamaño medio.
- Peso medido: 52 archivos de front (7.733 líneas) + 12 endpoints (939 líneas) + ~400 KB de diccionarios.
- La liga está EN CURSO (arrancó el 2026-10-05) con partidas, rachas y puntajes reales. De ahí la decisión de **BD separada + construcción en paralelo**: cero riesgo de perder la liga vieja.
- El puente de identidad existe y es limpio: el wordle identifica jugadores por email; el tracker persiste `people.google_email` y hace match OAuth por email exacto (`getPersonByEmail`).

## Specs
- **S1 — Paridad de reglas del juego (verbatim README del wordle):**
  - "6 intentos por palabra. Puntaje: 1º=6, 2º=5, 3º=4, 4º=3, 5º=2, 6º=1, no sacarla=0."
  - "1 pista por día: si la usás, ganar vale 1 punto."
  - "Racha: días laborables seguidos ganando (el finde no la corta, faltar sí)."
  - "La solución se evalúa en el servidor: nunca viaja al cliente."
  - "una palabra por día laborable (renueva 9:00 hora argentina), un juego por día por jugador"
- **S2 — Corte diario:** la palabra del día y el estado (ya jugó / no) se computan con corte 09:00 `America/Argentina/Buenos_Aires`; renueva en días laborables (saltea finde). Debe reproducir los 9 casos de borde del script `league:tz` original.
- **S3 — Arquitectura destino:** front de Vite/React 18/Router 7 → Next.js 16 App Router / React 19; los 12 endpoints de `api/` pasan a Route Handlers / Server Actions dentro del tracker.
- **S4 — Base de datos separada:** nueva DB Turso exclusiva del wordle. NO se reutiliza la DB del wordle viejo ni la del tracker. Construcción en paralelo; el wordle viejo sigue vivo hasta el corte. (Requiere una 2da conexión `@libsql/client`: hoy hay singleton sobre `TURSO_DATABASE_URL`.)
- **S5 — Identidad:** sesión Google del tracker (`getPersonSession` → `personId`). El email Google es el puente con la allowlist de jugadores.
- **S6 — Quién puede jugar [SUPUESTO ABIERTO — pendiente del usuario]:** ¿todo el equipo logueado puede jugar, o se mantiene un filtro allowlist sobre `people`? No bloquea T1–T3. Resolver antes de T4.
- **S7 — Diccionario:** validación de guesses contra el diccionario español de 5 letras (portar `valid-guesses.json` / `league-valid-es.json` / `word-list.json`; `wordle_5_solo_az.txt` como fuente del build).
- **S8 — Integración `/mis-tareas`:** el wordle queda accesible desde el área mis-tareas (nav item + página). Es el objetivo original del pedido.
- **S9 — Admin:** el tablero `/juridico` se porta como sección admin dentro del tracker (jugadores, palabras/pistas, métricas, fin de torneo).
- **S10 — Vista única idéntica (pedido 2026-10-15):** `/mis-tareas/wordle` deja de verse "como envevido" (sin header/sidebar/footer de mis-tareas) y pasa a ser "una vista unica" con "todo identico al ux ui de C:\Users\Gonza\Desktop\wordle-react-clone".
- **S11 — Paridad flujo + ranking (pedido 2026-10-15):** "tiene que ser todo igual mismo flujo mismas cosas mismis ranking" — Welcome/Header/Game/DayEnd/FinalPodium/RankingModal/InstructionModal, teclado, flip, copy ES, scoring 6→1, pista=1pto, corte 09:00 ART laborable, ranking con MEDALS/streak/share.
- **S12 — /juridico solo gonza (pedido 2026-10-15):** "mismo /juridico. que esta solo para el supervisor gonza todo adaptado aca" — `/juridico` solo supervisor gonza (isGonza), con ranking + palabras/pistas + métricas del Admin original adaptado.
- **Smell a corregir al reescribir (no bloquea):** el backend arma SQL por concatenación con `esc()` → parametrizar las queries.

## Tasks
- [x] T1 — Lógica de negocio pura (S1, S2) [inline] — VERDE 2026-10-14
  - `lib/wordle/league.ts`: corte 9:00 ART + palabra diaria + scoring + racha + `evaluateTiles`/`mergeKeyStatus`. Puro, sin I/O.
  - 35 tests (`tests/wordle-league.test.ts`): 9 casos borde tz + scoring + tiles c/repetición + racha laborable → 35/35.
- [~] T2 — Validador de palabras (S7, S1) [parcial]
  - Formato validado (`isValidWordFormat` en el núcleo). Falta `getValidWords` contra los 3 diccionarios copiados a `data/wordle/` (valid-guesses/league-valid-es/word-list). Se completa junto a los endpoints.
- [x] T3 — Capa de datos, BD separada (S4) [inline] — VERDE 2026-10-14
  - `lib/wordle/db.ts` (2do cliente libsql, `WORDLE_DATABASE_URL`, fallback `file:data/wordle.db`, NO toca el singleton del tracker) + `lib/wordle/store.ts` (schema + seed por índice laborable + repos PARAMETRIZADOS, se reemplazó el `esc()` por `?`/args).
  - 12 tests (`tests/wordle-store.test.ts`) sobre DB aislada: seed sin findes + agotamiento, round-trip plays, attempts idempotente, hints, totales numéricos, anti-inyección con comilla → 12/12.
- [~] T4 — Identidad (S5) [parcial] — sesión persona→googleEmail (`lib/wordle/identity.ts`). S6 abierto (asumí: juega toda persona con email Google).
  - Integrar sesión Google; mapear personId ↔ email ↔ allowlist. Define quién puede jugar.
- [~] T5 — Endpoints de juego (S1, S3) [parcial] — `daily-word` + `guess` listos (Route Handlers sobre el service verificado). Falta hint/ranking/attempts.
  - daily-word, guess, attempts, hint, ranking como Route Handlers / Server Actions.
- [~] T6 — UI vista única idéntica (S3, S10, S11) [inline, sin sidebar] — REABIERTO 2026-10-15: montar `wordle-real/WordleApp` en `/mis-tareas/wordle`, salir del chrome mis-tareas, theme/flip/copy ES verbatim. Slice1 VERDE afeee3e (shell vista única + page + wordle.css + chrome hider; 57 wordle tests pass, tsc clean).
- [ ] T7 — Ranking + racha UI idéntica (S1, S8, S11) [inline] — REABIERTO 2026-10-15: MEDALS/streak/share/Slack/countdown + `ranking` orden score DESC + `events`.
- [ ] T8 — Admin /juridico solo gonza paridad (S9, S12) [inline] — REABIERTO 2026-10-15: ranking + palabras/pistas + jugadores/métricas/fin torneo adaptado, gate isGonza.
- [~] T9 — Integración `/mis-tareas` vista única (S8, S10) [inline] — REABIERTO 2026-10-15: nav item queda, pero página sin layout embebido (route-group shell). Pendiente.
- [ ] T10 — Verificación end-to-end y paridad (todas) [ruta: verifier independiente — alto riesgo]
  - Reproducir 37 aserciones de contrato + 9 casos de borde + corte contra la nueva DB aislada. Diff de comportamiento vs wordle viejo.

## Delivery
- Estrategia: `ask-on-risk` (default). Pronóstico >> 400 líneas authored → avisar y encadenar (stacked a main o feature-branch-chain) antes del siguiente commit cuando se cruce el corte.
- Commits work-unit en rama de feature con tests junto al comportamiento. Push/PR/merge los decide el usuario.
- **Rama:** crear rama de feature antes del 1er commit (hoy estamos en `main`, con 1 cambio suelto del bloque next dev).

## Ruta declarada
- T1/T2/T3/T4: inline (contexto fresco al arrancar; T4 además depende de decisión de producto).
- T5: delegable (endpoint, superficie acotada).
- T6/T7/T8: paralelizables por Writer trigger si se lanzan juntas (superficies de UI disjuntas).
- T10: verifier independiente (toca auth, datos y contratos → alto riesgo).

## Log
- L1 (2026-10-14, verbatim): "che mirate el proyectito que tengo en C:\Users\Gonza\Desktop\wordle-react-clone / lo podemos meter dentro de mis-tareas en el sidebar para una actividad dinamica de todo el proyecto? / primero estudialo y decime que tan complejo seria hacerlo"
- L2 (2026-10-14): decisiones de arquitectura cerradas con el usuario — (1) alcance = PORT COMPLETO (no widget ni link); (2) BD SEPARADA, construcción en paralelo, corte al final (descarta compartir DB y migrar en caliente); (3) identidad = sesión Google del tracker. Abierto: S6 (quién puede jugar).
- L3 (2026-10-15, verbatim): "estoy en la vista de mis-tareas/wordle\n\npero no es lo que quiero. esta como envevido. yo quiero que sea una vista unica\nCon todo identico al ux ui de \nC:\\Users\\Gonza\\Desktop\\wordle-react-clone\n\ntiene que ser todo igual mismo flujo mismas cosas mismis ranking mismo /juridico. que esta solo para el supervisor gonza\n\ntodo adaptado aca.  esta algo construido pero esta a medias"

## Progress
- 2026-10-14: creado tras estudio de ambos códigos. Hallazgos: puente de identidad por `google_email`; dos DBs Turso separadas; peso 8.672 líneas + ~400 KB diccionarios; liga en curso desde 2026-10-05. Next: arrancar T1 (lógica pura, independiente de auth/DB → testeable de inmediato).
- 2026-10-14: rama `feature/wordle` creada desde main (HEAD 8544b9b). T1 y T3 VERDES (47 tests). Archivos nuevos: `lib/wordle/league.ts`, `lib/wordle/db.ts`, `lib/wordle/store.ts`, `tests/wordle-league.test.ts`, `tests/wordle-store.test.ts`, diccionarios en `data/wordle/`. Sin commit (pedido del usuario). Next: endpoints jugables (daily-word/guess/attempts/hint/ranking) + validador de diccionario (T2) + UI + integración sidebar + `/juridico`.
- 2026-10-15 slice1 vista única (afeee3e): `/mis-tareas/wordle` sale del chrome embebido (MisTareasChrome hider por pathname) y monta `wordle-real/WordleApp` full-screen `absolute h-dvh` + `wordle.css` tokens clon. Checks: 57 wordle tests pass, tsc clean. Assess: medium/under_budget (6 paths, 402 líneas) → sin review, queda pending al slice. Next: T6 resto (hint endpoint + Modal fix + FinalPodium/Toast), T7 ranking idéntico, T8 /juridico paridad solo gonza.
