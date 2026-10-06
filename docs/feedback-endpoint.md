# Endpoint externo de feedback (`POST /api/feedback`)

Endpoint server-to-server para que un supervisor cree feedback (tracking
records) de sus miembros sin pasar por la UI de `/tracking`. Reutiliza el mismo
servicio (`createTrackingRecord`), así que el contenido, la sanitización y la
validación son idénticos a los de la aplicación.

- **Auth**: token por supervisor. El token resuelve el tenant (`users.id`) y
  solo permite tocar miembros de ese tenant. Sin token válido → `401`
  (fail-closed).
- **Identificación del usuario**: el `email` corporativo del body se resuelve a
  persona (`people.google_email`, case-insensitive) y luego a member de ese
  tenant. Si falta la persona o el member → `404`.
- **Idempotencia**: opcional por header `Idempotency-Key`.
- **Rate limit**: por IP y por tenant (ver la sección final).

## 1. Crear un token

Los tokens se generan por terminal (no hay UI de generación ni revocación):

```bash
node --import tsx scripts/create-api-token.ts <username> [label]
```

Ejemplo:

```bash
node --import tsx scripts/create-api-token.ts alice "Supervisor Kelsoft"
```

El script imprime el token en claro **una sola vez**; el servidor solo persiste
su `sha256`. Guárdalo en el gestor de secretos del supervisor: no se puede
recuperar después. Si el `username` no existe, el script falla con un error
claro.

El comando necesita las envs de base de datos (`TURSO_DATABASE_URL` /
`TURSO_AUTH_TOKEN`) del entorno donde vive la base real.

## 2. Contrato del endpoint

| | |
|---|---|
| Método | `POST` (cualquier otro método responde `405`) |
| URL | `/api/feedback` |
| `Content-Type` | `application/json` |
| Auth | `Authorization: Bearer <token>` o `x-api-token: <token>` |
| Idempotencia | `Idempotency-Key: <string>` (opcional) |

### Body

| Campo | Tipo | Obligatorio | Detalle |
|---|---|---|---|
| `email` | string | Sí | Email corporativo de la persona. Resuelve persona → member del tenant. |
| `contentHtml` | string | No* | HTML del comentario. Se sanitiza: se quitan `script`/`style`, atributos `on*`, `href`/`src` y toda etiqueta fuera de la lista permitida. Tiene prioridad sobre `content`. |
| `content` | string | No* | Texto plano. Se escapa y se envuelve en `<p>`. Se usa solo si no viene `contentHtml`. |
| `recordDate` | string | No | Fecha `YYYY-MM-DD`. Si se omite, se usa la fecha de hoy. |
| `evaluations` | array | No | Una entrada por área evaluada (ver abajo). |
| `tasks` | array | No | Tareas vinculadas al registro (ver abajo). |

\* Debe venir `contentHtml` o `content` con contenido: si el comentario queda
vacío, el servicio responde `422`.

**`evaluations`**: `{ "areaId": string, "score": number, "maxScore"?: number, "weight"?: number }`

- `areaId`: uno de `compliance`, `quality`, `communication`, `proactivity`,
  `teamwork`, `attitude`.
- `score`: entero de `1` a `5`.
- Cada área puede evaluarse **una sola vez** por registro.
- `maxScore` (default `5`) y `weight` (default `1`) son opcionales; el rating
  general se calcula ponderado.

**`tasks`**: `{ "title": string, "description"?: string, "progress"?: number }`

- `title` es obligatorio; una tarea con `title` vacío se ignora.

### Respuesta

```json
{ "ok": true, "recordId": "<id del tracking record>" }
```

Error:

```json
{ "ok": false, "error": "<mensaje>" }
```

## 3. Ejemplos `curl`

Crear un feedback con evaluaciones y una tarea:

```bash
curl -X POST https://<host>/api/feedback \
  -H "Authorization: Bearer $FEEDBACK_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 2026-10-06-juan-01" \
  -d '{
    "email": "juan.perez@grupokelsoft.com",
    "content": "Buen desempeño esta semana.",
    "recordDate": "2026-10-06",
    "evaluations": [
      { "areaId": "compliance", "score": 5 },
      { "areaId": "quality", "score": 4 }
    ],
    "tasks": [
      { "title": "Llamar clientes", "description": "10 llamados", "progress": 50 }
    ]
  }'
```

Reintento idempotente (misma `Idempotency-Key`): devuelve el mismo `recordId`
sin duplicar el registro.

Alternativa con `x-api-token` y HTML:

```bash
curl -X POST https://<host>/api/feedback \
  -H "x-api-token: $FEEDBACK_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "email": "juan.perez@grupokelsoft.com",
    "contentHtml": "<p>Feedback con <strong>formato</strong>.</p>"
  }'
```

## 4. Códigos de error

| Código | Cuándo | Mensaje (ejemplos) |
|---|---|---|
| `400` | JSON malformado | `Cuerpo inválido: JSON malformado.` |
| `401` | Sin token, token desconocido o revocado | `No autorizado.` |
| `404` | El email no corresponde a una persona, o la persona no es member de este tenant | `No existe una persona con ese email.` · `El usuario no pertenece a este supervisor.` |
| `422` | Body que no es objeto, `email` faltante, fecha/evaluaciones/tareas inválidas, o validación del servicio (comentario vacío, área/score inválidos) | `El email es obligatorio.` · `La fecha debe usar el formato YYYY-MM-DD.` · `Área de evaluación inválida.` · `Puntuación 1-5 requerida.` |
| `429` | Se excedió el rate limit por IP o por tenant | `Demasiados pedidos, reintentá en un minuto.` |

En `429` la respuesta incluye el header `Retry-After` (segundos).

## 5. Idempotencia

Con el header `Idempotency-Key`, el servidor guarda la clave por tenant
(`api_feedback_requests`). Un reintento con la misma clave devuelve el
`recordId` creado la primera vez y **no** inserta un registro nuevo. Claves
distintas crean registros distintos.

La fila de idempotencia se escribe después del insert (sin transacción, por la
regla del repo): un crash entre ambos pasos puede duplicar el registro en un
reintento posterior.

## 6. Rate limits

Dos ventanas deslizantes en memoria, cada una de **60 pedidos por 60 segundos**:

- **Por IP**, antes de la autenticación: corta el abuso antes del lookup del
  token. La IP sale de `x-forwarded-for` (primer valor) o, si no, `x-real-ip`.
- **Por tenant** (`auth.userId`), después de la autenticación: un supervisor no
  agota su propia cuota.

Excedido el límite, el endpoint responde `429` con `Retry-After`.

> **Caveat honesto**: el limiter es estado **por proceso**. Cada instancia
> serverless (o worker) mantiene su propia ventana, así que el límite es por
> instancia, no global. Reemplazar el `Map` por un store distribuido (Redis,
> Turso) compartiría la ventana entre instancias sin tocar los call sites; el
> limiter vive en `lib/services/rate-limit.ts` y expone `checkRateLimit(key,
> { max, windowMs })`.
