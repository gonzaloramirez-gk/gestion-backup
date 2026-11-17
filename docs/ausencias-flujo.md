# Flujo de escritura de ausencias (temporal)

> Archivo local, para revisar y borrar. No es documentación permanente.

## 1. Camino de una ausencia

```mermaid
flowchart TD
  subgraph G["Gestion_supervisores — nuestro schema"]
    M["time_off aprobado<br/>(carga manual)"]
    V["vacation_requests + blocks<br/>(sup. y PM aprobaron)"]
    P["peopleforce_leaves oficiales<br/>(sin bajas)"]
    L["person_platform_links<br/>person_id ↔ profiles.id"]
    MET["ausencias_meta<br/>source + external_id + ausencia_id"]
  end

  subgraph A["auth_custom — plataforma externa"]
    AU["ausencias<br/>id, user_id, razon, fechas"]
  end

  M --> C
  V --> C
  P --> C
  L --> C

  C["5 controles<br/>1. origen único<br/>2. vínculo existe<br/>3. perfil activo, no dado de baja<br/>4. rango válido, máximo 45 días<br/>5. motivo mapeado a tipo"]

  C -->|rechaza| F
  C -->|"ya estaba publicado"| U["UPDATE de la misma fila<br/>(sin insertar otra)"]
  C -->|"idéntica y sin vínculo"| AD["ADOPTAR<br/>(meta apunta a la fila histórica)"]
  C -->|"solapa con otras fechas"| OV["No escribir:<br/>marcar para revisión"]
  C -->|"nada"| T["Transacción: INSERT"]

  T --> I["INSERT en auth_custom.ausencias"]
  I --> R["Leer la fila de vuelta<br/>y comparar user_id + fechas"]

  R -->|coincide| OK["Upsert de ausencias_meta<br/>con ausencia_id"]
  R -->|no coincide| RB["ROLLBACK"]
  RB --> F

  U --> AU
  AD --> AU
  U --> B
  AD --> B
  OV --> F

  OK --> AU
  OK --> B

  F["ausencias_meta sin ausencia_id<br/>+ fechas locales + last_error"]

  B{"Badge"}
  B -->|"LEFT JOIN encontró la fila"| VERDE["Verde: publicada"]
  B -->|"LEFT JOIN sin fila"| ROJO["NO SE CARGÓ EN PLATAFORMA"]
```

## 2. Modelo de datos

```mermaid
erDiagram
  people ||--o{ person_platform_links : vinculo
  people ||--o{ ausencias_meta : persona
  profiles ||--o| person_platform_links : cuenta
  ausencias_meta ||--o| ausencias : publica
```

- `ausencias_meta.ausencia_id` → `ausencias.id`. Si es `NULL`, nunca se publicó.
- `person_platform_links` traduce `people.id` ↔ `profiles.id`. Una persona, una cuenta.

## 3. Estados de `ausencias_meta`

| `ausencia_id` | Significado | Qué ve el calendario |
|---|---|---|
| con valor | Publicada y verificada | Verde |
| `NULL` | No se pudo publicar | Anillo ámbar + "NO SE CARGÓ EN PLATAFORMA" |
| con valor, pero la fila ya no existe | Alguien la borró del otro lado | Vuelve a ámbar solo |

## 4. Cuándo escribe sola

```mermaid
flowchart LR
  S["Todos los días ART"] --> J["Job 'ausencias'<br/>(después de peopleforce)"]
  J --> W["Ventana de 7 días<br/>lo que empieza o está en curso"]
  W --> MODE{"AUSENCIAS_MODE"}
  MODE -->|shadow| DR["Solo reporta en logs"]
  MODE -->|live| WR["Publica de verdad"]
  WR --> ROLL["Reversible por batch_id<br/>o por created_by como system:%"]
```

## 5. Reglas que no se rompen

- Lo manual se marca `created_by = 'manual'`: el rollback masivo **nunca** lo toca.
- Lo que cae fuera de la ventana de la corrida **no se cancela**: si no, cada día borraría el histórico.
- La tabla ajena no se declara en Drizzle: solo SQL crudo, para que un `migrate` no intente crearla.
- Sin vínculo de identidad no se publica: la ausencia queda guardada y marcada.
