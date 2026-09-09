# Guardias — Soketi en la VPS (realtime)

La vista `/guardias` funciona SIN realtime (modo básico, sin
auto-actualización: badge Básico + Reintentar manual).
Con Soketi deployado, suma **cursors en vivo + presencia + borrador
compartido en vivo + aviso instantáneo** cuando alguien guarda. Vercel no gasta nada: el browser se
conecta directo a la VPS.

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
> `ENABLE_CLIENT_MESSAGES` habilita los client events (`client-cursor`,
> `client-draft`, `client-saved`) que usa el tablero.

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
en modo básico (sin cursors, sin polling) y no rompe nada.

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

## 6. Borrador global (throttle)

El tablero persiste un snapshot global en `weekend_drafts` para sobrevivir
a la recarga. Throttle: debounce de 12s sobre la grilla convergente, con
pausa cuando la ventana pierde el foco y flush al ocultar o cerrar
(`visibilitychange` en hidden, `pagehide`, `beforeunload`). Las asignaciones
reales solo se escriben con Guardar.

Kill-switch sin deploy: con `GUARDIAS_DRAFTS_ENABLED=0` la acción
`saveWeekendDraftAction` responde `{ ok: true, disabled: true }` sin escribir
en la base. El vivo por ops sigue funcionando.
