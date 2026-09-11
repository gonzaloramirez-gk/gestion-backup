# Guardias — Soketi en la VPS (realtime)

La vista `/guardias` sincroniza el tablero SIEMPRE (con o sin Soketi) por
polling de revisión cada ~2s contra las server actions: el estado es
server-authoritative (tabla `weekend_board_state`, ver `docs/architecture.md`).
Soketi agrega **cursors en vivo + presencia**; el socket ya NO transporta ops
ni avisos de guardado. Sin envs de Soketi la vista funciona en modo básico
(badge Básico + Reintentar manual) y el polling la mantiene sincronizada igual.
Vercel no gasta nada: el browser se conecta directo a la VPS.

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
```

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

El bot necesita ser **miembro** de los 7 canales de célula
(`/invite @bot` en cada uno) y los scopes ya habilitados:
`channels:history` + `reactions:read` + `users:read.email`.

Los IDs de canal se cargan en `/guardias` → card "Canal de Slack".
El scan corre solo los viernes 09:00–17:00 ART (una vez), o a mano con
"Re-escanear".

## 5. Flujo semanal

1. Miércoles: cada supervisor postea la encuesta en su canal (fechas a mano).
2. Viernes 9am: el worker escanea los 7 canales y categoriza reacciones.
3. Viernes (debate por Meet): todos abren `/guardias`, ven candidatos con
   colores (verde = trabajó el finde pasado), arrastran a Sábado/Domingo
   con cupos, ven los cursors de los demás, y el PM guarda las decisiones.
4. Los colores del próximo finde salen de lo guardado (asignaciones reales).

## 6. Estado autoritativo + borrador (throttle)

El estado del tablero vive en `weekend_board_state` (migration 067): cada
mutación (arrastre, toggle de guardia) va a la server action
`applyGuardiasBoardOpAction`, que aplica con CAS por `revision`. El cliente
refresca por polling de revisión (~2s visible y en `/guardias`) y adopta el
payload autoritativo cuando la revisión cambia. El socket NO participa del
armado.

En paralelo, el tablero sigue persistiendo un snapshot en `weekend_drafts`
para la insignia "cambios recientes" (debounce de 12s, pausa en blur y flush
al ocultar/cerrar). Las asignaciones reales solo se escriben con Guardar.

Kill-switch sin deploy: con `GUARDIAS_DRAFTS_ENABLED=0` la acción
`saveWeekendDraftAction` responde `{ ok: true, disabled: true }` sin escribir
en la base. El armado autoritativo sigue funcionando por las server actions.
