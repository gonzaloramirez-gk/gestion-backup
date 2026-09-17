# Guardias — Soketi en la VPS (realtime)

La vista `/guardias` sincroniza el tablero SIEMPRE (con o sin Soketi): el
estado es server-authoritative (tabla `weekend_board_state`, ver
`docs/architecture.md`) y cada mutación viaja por las server actions.
Con Soketi encendido, el servidor publica `board-state` (revisión + payload)
por el canal apenas el CAS commitea, y TODOS los clientes adoptan el estado al
instante. El polling de revisión (20s con realtime live / 60s degradado) queda
como **fallback**: sin envs de Soketi la vista funciona en modo básico (badge
Básico + Reintentar manual) y el polling la mantiene sincronizada igual.
Soketi también agrega **cursors en vivo + presencia**; el socket nunca
transporta ops P2P. Vercel no gasta nada: el browser se conecta directo a la
VPS.

## 1. Contenedor Soketi (Dokploy)

Crear un servicio nuevo en Dokploy con la imagen `ghcr.io/soketi/soketi:1.6-16`
y estas envs:

```
SOKETI_DEFAULT_APP_ID=guardias-app
SOKETI_DEFAULT_APP_KEY=<clave pública, la usa el browser>
SOKETI_DEFAULT_APP_SECRET=<secreto, SOLO server>
SOKETI_PORT=6001
SOKETI_DEBUG=0
SOKETI_DEFAULT_APP_ENABLE_CLIENT_MESSAGES=1
SOKETI_DEFAULT_APP_MAX_CLIENT_EVENTS_PER_SECOND=120
```

> ⚠️ Verificá los nombres exactos de las envs contra la doc de tu versión
> de Soketi (el formato es `SOKETI_DEFAULT_APP_*` para el app default).
> `ENABLE_CLIENT_MESSAGES` habilita el único client event que usa el tablero:
> `client-cursor` (los cursores en vivo). Presencia va por el canal de
> presencia estándar de Pusher.

## 2. Traefik / dominio (Dokploy)

Apuntá un subdominio (ej. `ws.tu-dominio.com`) al contenedor en el puerto
6001. Traefik genera el certificado Let's Encrypt automáticamente → WSS.

## 3. Envs en Vercel/Dokploy (app web)

```
GUARDEN_REALTIME_KEY=<igual a SOKETI_DEFAULT_APP_KEY>
GUARDEN_REALTIME_SECRET=<igual a SOKETI_DEFAULT_APP_SECRET>
GUARDEN_REALTIME_HOST=ws.tu-dominio.com
GUARDEN_REALTIME_PORT=443
GUARDEN_REALTIME_SECURE=1
GUARDEN_REALTIME_APP_ID=guardias-app
```

`GUARDEN_REALTIME_APP_ID` debe coincidir con `SOKETI_DEFAULT_APP_ID`: es el app
id que recibe el trigger HTTP server-side de `board-state` (default
`guardias-app`).

La config se sirve al browser EN RUNTIME vía `/api/guardias/realtime-config`
(pide sesión supervisor/PM) — no hay envs `NEXT_PUBLIC_*` horneadas en el
build: podés cambiar host o key sin re-buildear. Sin estas envs la app corre
en modo básico (sin cursors ni presencia) y no rompe nada: el tablero se
sincroniza igual por polling de revisión.

> Compat: `/guaridas` redirige 308 → `/guardias` (página y API). El canal en
> vivo es `presence-guardias-general` (el auth acepta el viejo
> `presence-guaridas-general` una versión para no romper tabs vivos durante el
> deploy). El WS solo conecta montado en `/guardias`: al cambiar de vista,
> ocultar la pestaña o cerrar (`pagehide`/`beforeunload`) se desconecta.

## 4. Slack (bot ya andando)

El bot necesita ser **miembro** del único canal general de encuestas
(`/invite @bot` una sola vez) y los scopes ya habilitados:
`channels:history` + `reactions:read` + `users:read.email`.

El scan lee SOLO ese canal. El ID por defecto es `C02M096A9B5` y se puede
sobreescribir con la env `SLACK_WEEKEND_CHANNEL_ID` (staging/pruebas) sin
tocar código. La encuesta se puede publicar con "Publicar encuesta" en
`/guardias` (el worker de la VPS hace `chat.postMessage`) o pegarla a mano en
ese canal.

El tablero `/guardias` también lee SOLO ese canal: arma los candidatos con
`listWeekendPollsWithReactions(50, weekendGeneralChannelId())`. Cualquier
encuesta guardada de otros canales (canales de célula viejos) se **ignora por
completo** y no aporta candidatos. Para limpiar las filas heredadas de la
migración, ver la sección de limpieza al final.

## 5. Flujo semanal

1. Lunes o antes: la encuesta se publica en el canal general (fechas a mano o
   con la plantilla oficial).
2. Martes y miércoles 9 y 16 · jueves 9 y 10 (ART): el worker escanea el
   canal general y categoriza reacciones. La decisión de guardias es los
   **jueves**; el último tick automático es el jueves 10:00 ART (después solo
   corre el re-escaneo manual con `force`).
3. Jueves (debate): todos abren `/guardias`, ven candidatos con colores
   (verde = trabajó el finde pasado), arrastran a Sábado/Domingo con cupos,
   ven los cursors de los demás, y el PM guarda las decisiones.
4. Los colores del próximo finde salen de lo guardado (asignaciones reales).

## 6. Estado autoritativo + push + borrador (throttle)

El estado del tablero vive en `weekend_board_state` (migration 067): cada
mutación (arrastre, toggle de guardia) va a la server action
`applyGuardiasBoardOpAction`, que aplica con CAS por `revision`. Cuando el CAS
realmente escribe, el servidor publica `board-state` (`{revision, payload}`)
por el canal de Soketi y todos los clientes adoptan el payload autoritativo al
instante (guard monótono de revisión: una revisión vieja nunca pisa una más
nueva). El **polling de revisión** (20s con realtime live / 60s en modo
degradado) queda como fallback y sigue cubriendo a quien no tiene el socket.
El socket solo lleva el push del servidor + cursores: nunca ops P2P, y los
clientes no pueden forjar `board-state` (browsers solo emiten eventos
`client-`-prefijados).

En paralelo, el tablero sigue persistiendo un snapshot en `weekend_drafts`
para la insignia "cambios recientes" (debounce de 12s, pausa en blur y flush
al ocultar/cerrar). Las asignaciones reales solo se escriben con Guardar.

Kill-switch sin deploy: con `GUARDIAS_DRAFTS_ENABLED=0` la acción
`saveWeekendDraftAction` responde `{ ok: true, disabled: true }` sin escribir
en la base. El armado autoritativo sigue funcionando por las server actions.

## 7. Limpieza de encuestas de canales viejos (una vez)

Antes de la migración al canal general, el worker escaneaba ~7 canales de
célula y esas encuestas (+ reacciones) quedaron guardadas en `weekend_polls` /
`weekend_poll_reactions`. El tablero ya las ignora, pero conviene borrarlas
para no dejar basura histórica.

Script (dry-run por defecto; `--apply` ejecuta):

```
npx tsx scripts/purge-weekend-polls-other-channels.ts          # dry-run
npx tsx scripts/purge-weekend-polls-other-channels.ts --apply  # borra
```

Correrlo donde estén las envs `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN`
(la VPS del worker), contra la base productiva. Conserva íntegramente el canal
general `C02M096A9B5` (o el que fije `SLACK_WEEKEND_CHANNEL_ID`) y borra los
polls del resto de los canales con sus reacciones (reacciones primero por el
FK; los polls después). Es idempotente: correrlo dos veces no rompe.

NO toca asignaciones reales (`weekend_assignments`), candidatos manuales
(`weekend_manual_candidates`) ni el borrador: solo encuestas y reacciones de
Slack.
