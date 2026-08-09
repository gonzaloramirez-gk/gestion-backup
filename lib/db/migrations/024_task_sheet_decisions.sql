-- 024_task_sheet_decisions.sql — decisiones por fila en task_sheet_rows.
--
-- La planilla 1688 persiste las decisiones usadas cuando hay soft_match o
-- no_match: el Detail crudo (JSON), y los valores de atributo elegidos
-- (OFFERING_ATT_VALOR_DECISION / RIVAL_ATT_VALOR_DECISION). Se guardan por
-- fila para la vista de detalle de cada importación.

ALTER TABLE task_sheet_rows ADD COLUMN detail_json TEXT;
ALTER TABLE task_sheet_rows ADD COLUMN offering_att_valor_decision TEXT;
ALTER TABLE task_sheet_rows ADD COLUMN rival_att_valor_decision TEXT;
