# Tiempo neto por iniciativa (2026-10-21)

## Qué pasó

Reporte: el tiempo por iniciativa no descontaba el almuerzo ni los breaks. Había jornadas de +7:30 h.

## Cómo estaba

- `initiative_user_time_days.union_seconds` es la unión de los tramos de actividad: **incluye** el almuerzo y los breaks que caen dentro.
- `/api/analytics/times` usaba ese valor como bruto y calculaba `neto = bruto − bache`, así que las pausas quedaban dentro del neto.
- Auditoría 20/09–05/10: **1167 de 1422 filas (82%)** tenían pausas dentro de sus tramos. Peor caso: 7:46 → 6:06 (−100 min = 70 de almuerzo + 30 de breaks).

## Solución

- **Migración 114**: columnas `net_seconds` y `net_intervals_json` (NULL = fila previa, pendiente de backfill).
- **Un solo cálculo** en `lib/domain/user-day-time.ts` (`subtractWindows`) usando las ventanas canónicas de baches: almuerzo **12:55–14:05** (con gracia) y breaks **11:00–11:15 / 16:00–16:15**. No se duplicaron horarios.
- Todos los writers (plataforma, planilla y backfills) escriben el neto. El lector deriva el neto desde `intervals_json` si la columna es NULL, así el fix no depende del backfill.
- **API**: nuevo `pausasSegundos`; `netoSegundos` pasa a descontar pausas. `brutoSegundos` sigue siendo el crudo (tiempo con actividad abierta).
- **Tiempos exclusivos** (`/api/analytics/daily`) también consumen los intervalos netos.
- **UI**: columna "Pausas" y la ecuación `Bruto = Neto + pausas + bache pendiente`.

## Verificación

Caso real 24/09 (Franco Huarte):

```
bruto 448 min − pausas 100 min − pendiente 60 min = neto 288 min
```

Antes el neto daba 388 min (100 min de más).

## Operación

- **Consumir `netoSegundos`** para excluir tareas. El bruto mantiene las pausas a propósito.
- Backfill del histórico (desde 01/09): `npm run backfill:user-day-net` con las env de la DB real. En local: 4459 filas, 0 pendientes.
- La ventana de almuerzo es 12:55–14:05, no 13:00–14:00: los 5 minutos de gracia ya son la regla de toda la lógica de baches.
