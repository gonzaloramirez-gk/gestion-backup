# API de analíticas — tiempos exclusivos (`GET /api/analytics/daily`)

Contrato del endpoint diario para IRM Matcheador: **tiempo atribuido exclusivo
por persona × día × iniciativa**, sin contar dos veces el mismo segundo, con
estado de calidad explícito y metadatos de versión/actualización. Implementa
`CONTRATO_API_ANALYTICS_TIEMPOS_EXCLUSIVOS.md` (14/10/2026).

- **Base (producción)**: `https://tracker-gk.vercel.app/api/analytics/daily`
- **Solo GET** · **Auth**: los mismos tokens de API de la casa que
  `/api/analytics/times` y `/api/feedback` (ver `docs/api-analytics.md` § Autenticación).
- **Rate limit**: 60 pedidos/minuto por IP y por token, `429` + `Retry-After`.
- **Versiones**: `versionContrato = "1"`, `versionCalculo = "tiempos-exclusivos-v1"`.

## Parámetros

| Parámetro | Default | Descripción |
| --- | --- | --- |
| `desde` | hoy | Inicio del rango (`YYYY-MM-DD`, día ART). |
| `hasta` | = `desde` | Fin del rango, inclusive. **Rango máximo: 92 días.** |
| `usuario` | — | Filtro por `memberId` (roster). |
| `celula` | — | Filtro por célula (resuelta por el roster; cuentas sin identidad quedan fuera). |
| `iniciativa` | — | `plataforma:<schema_id>` o `planilla:<taskId>` (formato del contrato; valores de `iniciativaId`). |

**Alcance de los filtros**: la atribución exclusiva se calcula SIEMPRE sobre la
línea de tiempo COMPLETA del usuario/día (todas sus iniciativas) — los filtros
solo recortan qué filas/usuarios se devuelven. Un solape ambiguo no puede
"desaparecer" porque un filtro esconda a la otra iniciativa. Con
`iniciativa=` presente, `usuariosDia` no se incluye (el resumen del día es de
todas las iniciativas, no de una).

**Sin paginación (v1)**: cada consulta es un snapshot único y consistente;
para volúmenes grandes, acotar el rango (volumen real ≈ 1–3 filas por usuario
por día). `snapshotId` identifica el snapshot de forma determinística
(mismos datos ⇒ mismo id).

## Respuesta

```json
{
  "ok": true,
  "versionContrato": "1",
  "versionCalculo": "tiempos-exclusivos-v1",
  "zonaHoraria": "America/Argentina/Buenos_Aires",
  "rango": { "desde": "2026-10-13", "hasta": "2026-10-13" },
  "snapshotId": "1a2b3c4d5e6f7788",
  "calculadoEn": "2026-10-13T20:40:00.000Z",
  "datosHasta": "2026-10-13T20:30:00.000Z",
  "estadoActualizacion": "completo",
  "filas": [
    {
      "fecha": "2026-10-13",
      "personId": "per-ejemplo",
      "memberId": "mem-ejemplo",
      "usuarioKey": "alias-ejemplo",
      "celula": "Celula 5",
      "iniciativaId": "plataforma:iniciativa-a",
      "iniciativaOrigenId": "iniciativa-a",
      "fuente": "plataforma",
      "registradoSegundos": 10800,
      "atribuidoSegundos": 10800,
      "tiempoConfirmadoSegundos": 10800,
      "tiempoEstimadoSegundos": 0,
      "bacheSegundos": 900,
      "excesoSegundos": 300,
      "justificadoSegundos": 600,
      "pendienteCalculadoSegundos": 600,
      "pendienteAplicadoSegundos": 600,
      "excesoNoAplicadoSegundos": 0,
      "netoSegundos": 10200,
      "estadoCalidad": "confirmado",
      "motivosCalidad": []
    }
  ],
  "usuariosDia": [
    {
      "fecha": "2026-10-13",
      "personId": "per-ejemplo",
      "memberId": "mem-ejemplo",
      "usuarioKey": "alias-ejemplo",
      "celula": "Celula 5",
      "tiempoAtribuidoSegundos": 10800,
      "tiempoSinAtribuirSegundos": 600,
      "pendienteCalculadoSegundos": 900,
      "pendienteAplicadoSegundos": 900,
      "netoSegundos": 9900,
      "estadoCalidad": "inconsistente",
      "motivosCalidad": ["solape_entre_iniciativas"]
    }
  ]
}
```

### Metadatos

| Campo | Definición |
| --- | --- |
| `datosHasta` | **Watermark real**: máximo `computed_at` de los agregados leídos (hasta cuándo fueron procesadas las fuentes). `null` sin datos. |
| `estadoActualizacion` | `completo` = el rango no incluye hoy; `parcial` = incluye hoy (el día sigue en curso y pueden llegar correcciones). No es una promesa de ausencia de conflictos. |
| `snapshotId` | Hash determinístico del snapshot (versión + rango + filtros + watermark + conteos). Sin paginación, es diagnóstico. |

### Filas (`filas[]`) — una por fecha × persona × fuente × iniciativa

| Campo | Definición |
| --- | --- |
| `fecha` | Día ART (`YYYY-MM-DD`). Las filas son SIEMPRE diarias; los rangos no agregan días. |
| `personId` / `memberId` | Identidad canónica (match RPC / roster). `null` = sin resolver (no se inventa). |
| `usuarioKey` | Clave persistida primaria (username RPC si hay plataforma; si no, `memberId`). |
| `iniciativaId` | `plataforma:<schema_id>` \| `planilla:<taskId>` (formato del contrato). |
| `iniciativaOrigenId` | El id crudo (`schema_id` \| `taskId`). |
| `fuente` | `plataforma` \| `planilla`. |
| `registradoSegundos` | **Tiempo registrado**: unión de los tramos que constan en los registros de ESA iniciativa (sin doble conteo interno; puede contener superposiciones con otras iniciativas). |
| `atribuidoSegundos` | **Tiempo atribuido exclusivo**: segundos de sus tramos que NINGUNA otra iniciativa reclama. Σ atribuido + sin atribuir = unión de la línea de tiempo. |
| `tiempoConfirmadoSegundos` | = `atribuidoSegundos` en v1. |
| `tiempoEstimadoSegundos` | **Siempre 0** en v1: no se estima ni se proyecta nada. |
| `bacheSegundos` | Bache canónico de la línea de tiempo REGISTRADA de la iniciativa (ventanas ≥ 10 min según el modelo vigente; ver "Fuentes"). |
| `excesoSegundos` | Exceso bruto post-tope de los buckets por período (082). |
| `justificadoSegundos` | Justificaciones activas (ventanas + exceso) de esa fila. |
| `pendienteCalculadoSegundos` | `max(0, bache − justificadoVentanas) + excesoPendiente` — calculado POR usuario/día/iniciativa (una justificación de una fila nunca compensa otra). |
| `pendienteAplicadoSegundos` | `min(pendienteCalculado, atribuido)` — la deducción realmente aplicada. |
| `excesoNoAplicadoSegundos` | Diagnóstico: pendiente que no entró por el tope. |
| `netoSegundos` | `atribuidoSegundos − pendienteAplicadoSegundos` (≥ 0). |
| `estadoCalidad` | `confirmado` \| `inconsistente` (inconsistente ⇔ `motivosCalidad` no vacío). |
| `motivosCalidad` | `identidad_sin_resolver` (cuenta sin match RPC/roster: fila con `usuarioKey`, sin inventar identidad) · `solape_entre_iniciativas` (solo en `usuariosDia`). |

### Usuarios/día (`usuariosDia[]`)

Totales diarios del usuario = **Σ de sus filas** (mismo alcance; contrato S9).
`tiempoSinAtribuirSegundos` = segundos reclamados por **≥ 2 iniciativas** ese
día (ambiguos: no se dividen ni se asignan a una; contrato "No dividir por
partes iguales"). Los HUECOS entre tareas NO cuentan como "sin atribuir"
(nadie los reclamó).

## Invariantes garantizadas

1. Los intervalos atribuidos a distintas iniciativas de la misma persona/día no se intersectan.
2. `atribuidoSegundos` = Σ de sus tramos exclusivos; Σ por iniciativa = total del usuario/día.
3. `confirmado + estimado = atribuido` (en v1, estimado = 0).
4. `tiempoSinAtribuirSegundos` se informa por separado (nunca se normaliza ocultándolo).
5. `0 ≤ pendienteAplicadoSegundos ≤ atribuidoSegundos`; `neto = atribuido − aplicado`.
6. Totales y series son Σ de filas del mismo alcance (nunca la fórmula agregada del endpoint viejo).
7. Duraciones enteras, finitas y ≥ 0. `0` confirmado se distingue de "sin datos" (fila ausente).
8. Determinismo: misma fuente + versión ⇒ mismos resultados (sin duplicación por reintentos).

## Fuentes y semántica de timestamps (inventario)

| Fuente | Registro | Timestamp | Intervalo derivado |
| --- | --- | --- | --- |
| Plataforma | Entrega RPC ganadora por `(schema, task)` (dedupe por `attempt_number`/`submitted_at`) | `submitted_at` (momento de entrega, UTC) + `duration_seconds` | `[submitted − duration, submitted)`, descartando spans inválidos (cruzan medianoche ART → **no entran**, regla 104 — no se proyectan). |
| Planilla | Fila `done` por `(task, member, día)` | `timestamp_start`/`timestamp_end` wall ART (+ `elapsed_seconds` de fallback) | `[start, end)` por fila; sin end → `start + elapsed`. |

- **Plataforma = tiempo de proceso de la tarea (modelo tarea-y-espera)**: la
  duración incluye esperas; NO es atención humana verificada. Por eso el bache
  existe y por eso el neto puede clamar en 0.
- **Bache/exceso se calculan sobre la línea de tiempo REGISTRADA** y se
  adjuntan a la fila (decisión documentada y versionada — no se trasladan
  silenciosamente descuentos de una línea corregida).
- Los tramos por (día, persona, iniciativa) provienen del agregado persistido
  106 (fusionados, disjuntos). El motor de exclusividad solo intersecciona
  tramos ENTRE iniciativas — sin escanear crudos en cada consulta.

## Errores

| Código | Cuándo |
| --- | --- |
| 400 | Fecha inválida, rango invertido, > 92 días, `iniciativa` sin prefijo válido, `usuario`/`celula` fuera de límite. |
| 401 | Token ausente, inválido o revocado (JSON, sin redirect). |
| 429 | Rate limit (`Retry-After`). |
| 500 | Error interno (sin detalle; log del server). |

## Ejemplos

```bash
TOKEN="<tu-token>"

# Un día completo (todas las personas e iniciativas)
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://tracker-gk.vercel.app/api/analytics/daily?desde=2026-10-13&hasta=2026-10-13"

# Un mes, solo una célula
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://tracker-gk.vercel.app/api/analytics/daily?desde=2026-10-01&hasta=2026-10-31&celula=Celula%205"

# Una iniciativa puntual
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://tracker-gk.vercel.app/api/analytics/daily?desde=2026-10-13&hasta=2026-10-13&iniciativa=plataforma:ga_coins"
```

## Conciliación con los endpoints existentes

- `times`/`scope` quedan **intactos** para sus consumidores. Diferencias
  conocidas (documentadas, no silenciadas):
  - El `totales.pendiente` de `times` usa una fórmula agregada (clamp por
    usuario y sin el exceso pendiente en la recomputación) que puede diferir de
    la Σ de sus filas (clamps por día + exceso). El contrato diario SIEMPRE usa
    Σ de filas.
  - `sin atribuir` (contrato nuevo) ≠ "efectivo"/unión del endpoint viejo: acá
    los segundos reclamados por dos iniciativas NO se asignan a ninguna.
- `scope` sigue mostrando solo iniciativas del catálogo activo; `daily` es
  data-driven (las archivadas con actividad dentro del rango aparecen).

## Limitaciones honestas (v1)

- No se estima nada (`tiempoEstimadoSegundos = 0`); estados mixtos no existen.
- Justificaciones de exceso sin período no entran al neteo del exceso (sí al
  total `justificadoSegundos`) — misma semántica vigente del overview.
- Cuentas sin identidad se conservan con `usuarioKey` + motivo (no se unen por
  similitud de nombres).
- Plataforma no reconstruye "atención efectiva": es tiempo de proceso.
