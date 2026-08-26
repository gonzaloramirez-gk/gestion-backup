-- 042_task_sheet_rows_content_unique.sql — limpieza one-time de duplicados.
--
-- El bug: la identidad usada para dedupe era la POSICIÓN (sort_order), pero
-- la misma fila física de la planilla cambia de sort_order cuando la hoja se
-- edita/ordena o cuando el esquema de derivación cambió (030: raw index →
-- index*10+siteIndex). Así, la misma fila se re-insertaba en cada nueva
-- posición: 75.515 filas totales vs 51.954 de contenido distinto (~23.5K
-- copias exactas en la DB local).
--
-- Acá se ELIMINAN las copias exactas (one-time). La prevención hacia adelante
-- NO usa un UNIQUE por contenido: Price Validation persiste N resultados de
-- la MISMA fila con timestamps y resultado idénticos (solo difieren en
-- sort_order) y deben sobrevivir. El dedup continuo es a nivel de app en
-- insertSheetRows (pre-chequeo de contenido antes del batch).

-- Eliminar copias exactas conservando la fila más antigua (id menor).
DELETE FROM task_sheet_rows
WHERE id NOT IN (
  SELECT MIN(id) FROM task_sheet_rows
  GROUP BY task_id, member_id, date, result,
           COALESCE(timestamp_start, ''), COALESCE(timestamp_end, ''),
           COALESCE(elapsed_seconds, -1), COALESCE(detail_json, ''),
           COALESCE(offering_att_valor_decision, ''), COALESCE(rival_att_valor_decision, '')
);