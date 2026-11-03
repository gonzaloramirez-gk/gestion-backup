# Cutover Turso → Supabase (`tracker`) — Proyecto Web Matcheador

> Estado del código: **terminado**. Lo que queda es acoplar el deploy al Supabase del
> proyecto Matcheador y mover los datos. Todo el tracker vive en el schema **`tracker`**;
> el schema `public` del proyecto (que usan las otras herramientas) **no se toca**.

---

## 1. Flujo completo

```mermaid
flowchart TD
    subgraph F0["Fase 0 · Ensayo en staging (sin apuro)"]
        A0["drizzle-kit migrate<br/>crea schema tracker"] --> A1["slices 01 → 04<br/>RLS · PostgREST · GRANTs"]
        A1 --> A2["migrate-data-to-supabase.ts<br/>Turso → tracker"]
        A2 --> A3["verify-data-parity.ts<br/>94/94"]
        A3 --> A4{"¿PASS?"}
        A4 -- "no" --> A5["Analizar la tabla que difiere<br/>el verifier dice cuál"] --> A2
    end

    A4 -- "sí" --> B0

    subgraph F1["Fase 1 · Ventana de mantenimiento (producción)"]
        B0["CONGELAR escrituras<br/>parar worker + pausar deploy Vercel"]
        B0 --> B1["DDL: drizzle-kit migrate<br/>0000 → 0006"]
        B1 --> B2["slices 01 → 04<br/>como owner"]
        B2 --> B3["Copiar datos<br/>Turso (solo lectura) → tracker"]
        B3 --> B4["verify-data-parity<br/>94/94"]
        B4 --> B5{"¿PASS?"}
        B5 -- "no" --> B6["NO avanzar<br/>Turso sigue intacto"]
        B5 -- "sí" --> B7["slice-05<br/>seeds que el DDL no lleva"]
        B7 --> B8["FLIP: DB_DRIVER=supabase<br/>+ SUPABASE_DB_URL"]
        B8 --> B9["arrancar el worker<br/>con el MISMO driver"]
        B9 --> B10["smoke: login · baches<br/>analytics · wordle"]
        B10 --> B11{"¿OK?"}
        B11 -- "sí" --> B12["DESCONGELAR<br/>producción en Supabase"]
        B11 -- "no" --> R1["ROLLBACK:<br/>DB_DRIVER=libsql"]
    end

    R1 --> R2["Turso intacto<br/>cero pérdida"]
```

---

## 2. Qué pasa con los datos (Turso se lee, nunca se escribe)

```mermaid
sequenceDiagram
    autonumber
    participant OP as Operador
    participant SRC as Turso (producción)
    participant MIG as migrate-data-to-supabase.ts
    participant PG as Supabase · schema tracker
    participant VER as verify-data-parity.ts

    OP->>MIG: TURSO_DATABASE_URL + SUPABASE_DB_URL
    MIG->>SRC: SELECT * por tabla (solo lectura)
    SRC-->>MIG: 93 tablas · ~1,09 M filas
    loop una transacción por tabla
        MIG->>PG: INSERT en chunks de 1000<br/>synchronous_commit=off
    end
    MIG-->>OP: PASS — 93 tablas · 0 fallas
    OP->>VER: verificación de contenido
    VER->>SRC: SELECT * (todas las filas)
    VER->>PG: SELECT * (todas las filas)
    VER-->>OP: PASS 94/94 · checksums iguales
```

**Por qué dos chequeos distintos:** el script de copia cuenta filas; el verifier compara
**contenido** (dos checksums conmutativos de 64 bits por tabla). Un conteo igual no prueba nada.

---

## 3. Arquitectura destino en el proyecto Matcheador

```mermaid
flowchart LR
    subgraph APP["Deploy del tracker"]
        W["App Next.js<br/>DB_DRIVER=supabase"]
        K["Worker<br/>DB_DRIVER=supabase"]
    end

    subgraph SB["Supabase · Proyecto Web Matcheador"]
        subgraph PUB["schema public"]
            P1["tablas de las<br/>otras herramientas"]
        end
        subgraph TRK["schema tracker · 97 tablas"]
            T1["users · people · members · tasks"]
            T2["initiative_* · gap_* · analytics"]
            T3["captcha_* · wordle · manual_loads"]
            T4["RLS deny-by-default<br/>sin políticas"]
        end
    end

    W -->|"search_path=tracker<br/>pinned en el startup packet"| TRK
    K -->|"mismo search_path"| TRK
    W -.->|"NO toca"| PUB
    K -.->|"NO toca"| PUB
```

**Aislamiento:** el tracker nunca escribe en `public`. Las otras herramientas del proyecto
siguen leyendo y escribiendo en `public` sin enterarse del cutover.

---

## 4. Orden de las migraciones (por qué `slice-05` va al final)

```mermaid
flowchart LR
    D["DDL<br/>drizzle/0000 → 0006"] --> S["slices 01 → 04<br/>RLS · PostgREST · GRANTs"]
    S --> C["datos reales<br/>Turso → tracker"]
    C --> V["verify-data-parity"]
    V --> F["slice-05<br/>seeds"]
    F --> L["flip"]
```

`slice-05` siembra lo que el DDL no lleva (plantillas del bot de captcha, activación de avisos).
Si corriera **antes** de los datos, sus filas fijas chocan con las reales y el resultado queda con
duplicados. Ya está protegido (siembra solo si la tabla está vacía), pero el orden correcto es este.

---

## 5. Variables de entorno del deploy

| Variable | Para qué | Nota |
|---|---|---|
| `DB_DRIVER=supabase` | elige el motor | obligatorio en app **y** worker |
| `SUPABASE_DB_URL` | conexión del proceso | **session mode (5432) o directa**, no el pooler 6543 |
| `SUPABASE_DB_URL_DIRECT` | migraciones / `drizzle-kit` | conexión directa |
| `SUPABASE_DB_SSL` | TLS | default `require`; `disable` solo para un Postgres local |
| `SUPABASE_DB_MAX_CONNECTIONS` | pool por instancia | default 5; sumar instancias contra `max_connections` |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | **solo** el script de copia | el deploy nuevo no las necesita |

---

## 6. Checklist ejecutable

```bash
# Fase 0 · staging (repetir hasta PASS)
SUPABASE_DB_URL_DIRECT=<directa> npx drizzle-kit migrate
# slices 01→04 a mano en el SQL Editor (como owner)
TURSO_DATABASE_URL=<turso> TURSO_AUTH_TOKEN=<token> \
SUPABASE_DB_URL=<staging> npx tsx scripts/migrate-data-to-supabase.ts
SUPABASE_DB_URL=<staging> npx tsx scripts/verify-data-parity.ts
# slice-05 a mano
DB_DRIVER=supabase SUPABASE_DB_URL=<staging> npx tsx scripts/verify-wordle.ts
DB_DRIVER=supabase SUPABASE_DB_URL=<staging> npx tsx scripts/sync-worker.ts --once

# Fase 1 · producción (dentro de la ventana)
#   1. parar el worker · pausar el deploy de Vercel
#   2. mismos comandos contra la URL de producción
#   3. verify-data-parity → PASS 94/94
#   4. slice-05
#   5. DB_DRIVER=supabase + SUPABASE_DB_URL en app y worker, redeploy
#   6. smoke del checklist 7 · descongelar
```

## 7. Smoke mínimo después del flip

- [ ] Login con Google (usa `login_logs` + IP intel).
- [ ] `/` y `/seguimiento` (baches del día).
- [ ] Justificar un bache y anularlo (contrato de justificaciones).
- [ ] `/analytics` (tiempos por iniciativa, neto y efectivo).
- [ ] `/captchas` (histórico de captchas).
- [ ] `/mis-tareas/wordle` (partida completa).
- [ ] Worker: `/health` del intake y un `--once` limpio.

## 8. Rollback

Mientras Turso exista y no se borre, el rollback es **una variable**:

```bash
DB_DRIVER=libsql   # vuelve a Turso, que nunca se modificó
```

Sin pérdida de datos: el cutover es **aditivo** (schema nuevo) y la copia es de solo lectura
sobre Turso. Si el flip sale mal, se revierte el deploy y no se pierde nada.
