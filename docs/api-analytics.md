# API de analíticas (solo lectura)

Endpoints **GET** que exponen la misma data de la página `/analytics` — tiempos
de actividad por **usuario, célula e iniciativa** — con la misma fuente de la
verdad (uniones efectivas sin doble conteo, bache + exceso como "bache diario",
mismos clamps de neto). Pensada para scripts, planillas y consumidores externos.

- **Base (producción)**: `https://tracker-gk.vercel.app/api/analytics/...`
- **Base (local)**: `http://localhost:3000/api/analytics/...`
- **Solo GET**: el resto de los métodos responde 405.

| Endpoint | Qué devuelve |
| --- | --- |
| [`GET /api/analytics/times`](#get-apianalyticstimes) | Los tiempos del rango: por iniciativa (filas por usuario) o por usuario (filas por iniciativa). |
| [`GET /api/analytics/scope`](#get-apianalyticsscope) | Qué iniciativas y usuarios tuvieron actividad real en el rango (para descubrir qué pedir, con nombres). |
| [`GET /api/analytics/daily`](api-analytics-daily.md) | **Tiempos exclusivos** por persona × día × iniciativa (contrato IRM): atribuido/sin atribuir, calidad explícita y versiones de cálculo. |

---

## Autenticación

Los MISMOS tokens de API de la casa que usa `POST /api/feedback` (hash sha256
persistido en la base — el valor en claro existe solo al crearlo).

Enviá el token en **cualquiera** de estos headers:

```
Authorization: Bearer <token>
```

```
x-api-token: <token>
```

Sin token válido → `401 { "ok": false, "error": "No autorizado." }` (fail-closed:
también un token revocado).

### Crear un token (local)

Desde la raíz del repo (con dependencias instaladas):

```bash
node --import tsx scripts/create-api-token.ts <username> [label]
```

- `username`: cualquier usuario existente en ESA base (es la identidad dueña del
  token; el API es de lectura global — el token no restringe qué se ve). Si no
  existe, el script falla con `Usuario desconocido: <username>`.
- `label`: texto libre para identificarlo (ej. `"dev-juan · API analiticas"`).
- El token en claro se imprime **UNA sola vez** — guardalo en el gestor de
  secretos. La base solo guarda su sha256.

### Crear el token de PRODUCCIÓN

El script apunta a la base que digan las envs: con `TURSO_DATABASE_URL` +
`TURSO_AUTH_TOKEN` de **producción** (Vercel → proyecto → Settings → Environment
Variables) el token se crea en la base real:

```powershell
# PowerShell
$env:TURSO_DATABASE_URL = "libsql://<base-prod>"
$env:TURSO_AUTH_TOKEN  = "<token-turso>"
node --import tsx scripts/create-api-token.ts gonza "API analiticas prod"
```

```bash
# bash
export TURSO_DATABASE_URL="libsql://<base-prod>"
export TURSO_AUTH_TOKEN="<token-turso>"
node --import tsx scripts/create-api-token.ts gonza "API analiticas prod"
```

Si esas envs ya están en `.env.local`:

```bash
node --env-file=.env.local --import tsx scripts/create-api-token.ts gonza "API analiticas prod"
```

> El script hace el boot normal de la conexión (aplica migraciones pendientes y
> backfills guardados por marcador): con la base al día es instantáneo. Un token
> creado contra la base local **NO** funciona en producción (y viceversa).

**Verificación**: probá el token nuevo contra producción — `200` = quedó en la
base correcta; `401` = apunta a otra base; `404` = las rutas todavía no están
deployadas:

```powershell
Invoke-RestMethod -Headers @{ Authorization = "Bearer <token-nuevo>" } `
  "https://tracker-gk.vercel.app/api/analytics/scope?desde=2026-10-01&hasta=2026-10-14"
```

### Entrega a otro dev (checklist)

1. Creá **un token por consumidor**, con `label` que diga quién y para qué — así
   revocar uno no afecta a los demás.
2. Pasale el token por el gestor de secretos (no por chat ni commit) + la base
   URL (`https://tracker-gk.vercel.app`) + este documento como contrato.
3. Del lado del consumidor: header `Authorization: Bearer <token>` (o
   `x-api-token`) desde su script/servicio, guardado como variable de entorno —
   nunca commiteado.
4. Rotación: creá el token nuevo → cambiá al consumidor → revocá el viejo.

### Revocar un token

`revokeApiToken(idOrHash)` (repo `api-tokens`) lo deja inactivo al instante, sin
redeploy. `listApiTokensByUser(userId)` lista los tokens de un usuario.

## Rate limit

- **60 pedidos por minuto** por IP (antes de auth) y por token (después de auth).
- Excedido → `429` con header `Retry-After` (segundos):

```json
{ "ok": false, "error": "Demasiados pedidos, reintentá en un minuto." }
```

- El limitador es **en memoria, por instancia** (misma limitación documentada del
  intake y del feedback): cada instancia serverless tiene su propia ventana.

## Formatos y reglas comunes

- **Fechas**: `YYYY-MM-DD` (día ART, Argentina). Default: **hoy**.
- **Rango máximo**: **92 días** por consulta (responde 400 si excede).
- **Horas**: `"HH:MM"` en ART (`null` cuando no hay actividad que promediar).
- **Duraciones**: segundos enteros.
- **Respuestas de error**: `{ "ok": false, "error": "..." }` con código HTTP.
- Todas las respuestas llevan `Cache-Control: no-store`.

---

## GET /api/analytics/times

### Parámetros

| Parámetro | Default | Descripción |
| --- | --- | --- |
| `desde` | hoy | Inicio del rango (`YYYY-MM-DD`). |
| `hasta` | = `desde` | Fin del rango, inclusive. |
| `foco` | `iniciativa` | `iniciativa` (filas por usuario) o `usuario` (filas por iniciativa). Si mandás `usuario` sin `schema`/`task`, se infiere `foco=usuario`. Se acepta en cualquier capitalización; los parámetros que no aplican al foco elegido responden **400** (nunca se ignoran en silencio). |
| `schema` | — | **Foco iniciativa · plataforma**: `schema_id` de la iniciativa (el `id` que devuelve `/scope` con `fuente: "plataforma"`). |
| `task` | — | **Foco iniciativa · planilla**: id de la tarea (el `id` que devuelve `/scope` con `fuente: "planilla"`). |
| `celula` | — | Filtro opcional por célula (solo foco iniciativa). |
| `usuario` | — | **Foco usuario**: `memberId` (el que devuelve `/scope` en `usuarios`). |

Exactamente uno de `schema` / `task` es obligatorio en el foco iniciativa.

### Respuesta · `foco=iniciativa` (plataforma)

`GET /api/analytics/times?desde=2026-10-01&hasta=2026-10-02&schema=ga_coins`

> **Tiempos netos (cambio 2026-10-21).** `brutoSegundos` es el tiempo con
> actividad abierta: **incluye** el almuerzo (12:55–14:05, con gracia) y los
> breaks fijos (11:00–11:15, 16:00–16:15) que caen dentro de los tramos.
> `pausasSegundos` es cuánto de ese bruto son esas pausas, y `netoSegundos` es
> el tiempo efectivo (`bruto − pausas − pendiente`). **Para excluir tareas usá
> `netoSegundos`**, no el bruto. La vista `foco=usuario` todavía no separa
> pausas: no expone `pausasSegundos`.

```json
{
  "ok": true,
  "foco": "iniciativa",
  "fuente": "plataforma",
  "iniciativa": "ga_coins",
  "rango": { "desde": "2026-10-01", "hasta": "2026-10-02" },
  "celula": null,
  "totales": {
    "brutoSegundos": 26100,
    "pausasSegundos": 3000,
    "bacheSegundos": 5400,
    "excesoSegundos": 1200,
    "justificadoSegundos": 600,
    "pendienteSegundos": 6000,
    "netoSegundos": 17100
  },
  "filas": [
    {
      "usuario": "Nicolás Llanos",
      "usuarioKey": "nicolas.llanos",
      "celula": "Célula 5",
      "memberId": "mem-123",
      "personId": "per-456",
      "inicio": "09:28",
      "fin": "17:07",
      "dias": 2,
      "brutoSegundos": 26100,
      "pausasSegundos": 3000,
      "bacheSegundos": 5400,
      "excesoSegundos": 1200,
      "excesoPorPeriodo": { "manana": 800, "tarde": 400 },
      "justificadoSegundos": 600,
      "pendienteSegundos": 6000,
      "netoSegundos": 17100
    }
  ],
  "serie": [
    { "fecha": "2026-10-01", "brutoSegundos": 12600, "pausasSegundos": 1500, "bacheSegundos": 2400, "justificadoSegundos": 0, "pendienteSegundos": 2400, "netoSegundos": 8700 },
    { "fecha": "2026-10-02", "brutoSegundos": 13500, "pausasSegundos": 1500, "bacheSegundos": 3000, "justificadoSegundos": 600, "pendienteSegundos": 3600, "netoSegundos": 8400 }
  ]
}
```

- `inicio` / `fin`: promedio (HH:MM ART) de la primera entrada y la última
  salida por día del usuario EN esa iniciativa.
- `brutoSegundos`: **unión real** de intervalos (si dos tareas se pisan, el
  tiempo compartido cuenta UNA vez). `memberId`/`personId` son `null` cuando no
  aplican (`personId` = persona de PeopleForce/roster; sirve para cruzar con
  `/scope`).
- `bacheSegundos`: el bache canónico (ventanas + el self de tareas ≥ 10 min,
  modelo tarea-y-espera). `excesoPorPeriodo`: exceso post-tope por período
  (mañana/tarde), siempre con ambas llaves.
- `serie`: un punto por día del rango completo (días sin datos = 0).
- En planilla (`task=`), `iniciativa` vuelve con el id canónico del dominio
  (`sheets:<taskId>`); el `id` que expone `/scope` es el `taskId` crudo.
- **Conciliación**: `totales` usa una fórmula agregada (clamp por usuario y sin
  exceso pendiente en la recomputación) que puede diferir de la suma de las
  filas (clamps por día + exceso incluido). El contrato de tiempos exclusivos
  ([`api-analytics-daily.md`](api-analytics-daily.md)) siempre suma filas.

### Respuesta · `foco=usuario`

`GET /api/analytics/times?foco=usuario&usuario=mem-123&desde=2026-10-01&hasta=2026-10-02`

```json
{
  "ok": true,
  "foco": "usuario",
  "usuario": { "memberId": "mem-123", "nombre": "Nicolás Llanos", "celula": "Célula 5" },
  "rango": { "desde": "2026-10-01", "hasta": "2026-10-02" },
  "totales": {
    "brutoSegundos": 15300,
    "bacheSegundos": 2400,
    "excesoSegundos": 0,
    "justificadoSegundos": 600,
    "pendienteSegundos": 1800,
    "netoSegundos": 13500,
    "brutoSumaSegundos": 19500,
    "solapadoSegundos": 4200
  },
  "filas": [
    {
      "iniciativa": "M6",
      "iniciativaId": "sheets:task-1",
      "fuente": "planilla",
      "inicio": "09:20",
      "fin": "17:30",
      "dias": 2,
      "brutoSegundos": 11700,
      "solapadoSegundos": 2100,
      "bacheSegundos": 1800,
      "excesoSegundos": 0,
      "excesoPorPeriodo": { "manana": 0, "tarde": 0 },
      "justificadoSegundos": 600,
      "pendienteSegundos": 1200,
      "netoSegundos": 10500
    }
  ],
  "serie": [
    { "fecha": "2026-10-01", "brutoSegundos": 7200, "bacheSegundos": 1200, "justificadoSegundos": 0, "pendienteSegundos": 1200, "netoSegundos": 6000 },
    { "fecha": "2026-10-02", "brutoSegundos": 8100, "bacheSegundos": 1200, "justificadoSegundos": 600, "pendienteSegundos": 600, "netoSegundos": 7500 }
  ]
}
```

- `totales.brutoSegundos` es el **efectivo** (unión entre iniciativas: lo que el
  usuario realmente trabajó). `brutoSumaSegundos` es la suma de los brutos por
  iniciativa y `solapadoSegundos` = `brutoSuma − efectivo` (tiempo pisado entre
  iniciativas, mismo día). `filas[].solapadoSegundos` es lo pisado por OTRAS
  iniciativas ese día.

### Errores de `times`

| Código | Cuándo |
| --- | --- |
| 400 | Fecha inválida, rango invertido, > 92 días, `foco` inválido, `schema`+`task` juntos o ausentes, `usuario` con foco iniciativa, `foco=usuario` con `schema`/`task`/`celula`, falta `usuario` con foco usuario, `celula` > 64 chars. |
| 401 | Token ausente, inválido o revocado. |
| 404 | `usuario` (memberId) inexistente. |
| 429 | Rate limit (ver `Retry-After`). |
| 500 | Error interno (detalle solo en el log del server). |

---

## GET /api/analytics/scope

Actividad REAL del rango (espejo del selector inteligente de `/analytics`):
qué iniciativas y usuarios trabajaron — con nombres — para descubrir qué pedir
en `times` sin conocer los ids internos. Fuente: agregado persistido, cero
escaneo de crudos.

### Parámetros

| Parámetro | Default | Descripción |
| --- | --- | --- |
| `desde` | hoy | Inicio del rango. |
| `hasta` | = `desde` | Fin del rango, inclusive. |
| `celula` | — | Filtro opcional por célula. |

`GET /api/analytics/scope?desde=2026-10-01&hasta=2026-10-02`

```json
{
  "ok": true,
  "rango": { "desde": "2026-10-01", "hasta": "2026-10-02" },
  "celula": null,
  "iniciativas": [
    { "id": "ga_coins", "nombre": "GA Coins", "fuente": "plataforma" },
    { "id": "task-1", "nombre": "M6", "fuente": "planilla" }
  ],
  "usuarios": [
    { "memberId": "mem-123", "nombre": "Nicolás Llanos", "celula": "Célula 5" }
  ]
}
```

- `iniciativas[].id` se pasa **tal cual** a `times`: `schema=<id>` si
  `fuente=plataforma`, `task=<id>` si `fuente=planilla`. Ordenadas por fuente y
  nombre. Sin actividad en el rango → arreglos vacíos.
- Solo lista iniciativas del catálogo **activo** (las archivadas no aparecen
  aunque tengan histórico). Para histórico con archivadas incluidas, usar
  [`/api/analytics/daily`](api-analytics-daily.md) (data-driven, sin catálogo).

---

## Ejemplos rápidos

### curl

```bash
TOKEN="<tu-token>"

# Actividad del mes
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://tracker-gk.vercel.app/api/analytics/scope?desde=2026-10-01&hasta=2026-10-14"

# Por usuario (todas sus iniciativas)
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://tracker-gk.vercel.app/api/analytics/times?foco=usuario&usuario=mem-123&desde=2026-10-01&hasta=2026-10-14"

# Por iniciativa (plataforma, todos sus usuarios)
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://tracker-gk.vercel.app/api/analytics/times?desde=2026-10-01&hasta=2026-10-14&schema=ga_coins"
```

### PowerShell

```powershell
$token = "<tu-token>"
$headers = @{ Authorization = "Bearer $token" }

Invoke-RestMethod -Headers $headers `
  "https://tracker-gk.vercel.app/api/analytics/times?desde=2026-10-01&hasta=2026-10-14&schema=ga_coins"
```

---

## Notas de datos (misma verdad que /analytics)

- **Bruto = tiempo efectivo** (unión de intervalos, los solapes cuentan una vez);
  nunca la suma bruta de filas. En la vista por usuario el solapado entre
  iniciativas está explicitado (`solapadoSegundos`).
- **Bache**: modelo tarea-y-espera de `/members/baches` (incluye el self de
  tareas ≥ 10 min). **Exceso por períodos** (post-tope) se suma como "bache
  diario". **Justificado** descuenta por ancla (ventanas vs exceso, capeado).
  **Neto** = bruto − pendiente, con clamp ≥ 0.
- Series y totales salen de los agregados persistidos (día × iniciativa ×
  usuario) — mismos números que ves en la página para el mismo rango y filtros.
