-- 056: Retiro del tracker de ausencias viva (spec 2026-09).
--
-- El modelo de datos (inicio/fin por fila, nada mientras la tarea está
-- abierta) no permite medir inactividad en tiempo real: el estado
-- slack_absence_alerts y sus re-avisos cada 5 min no eran medibles y
-- producían falsos "sigue ausente" (ej: tarea archivada antes de que su
-- última fila entrara por sync). Queda SOLO el aviso de bache CERRADO
-- (> 25 min, al sync) — el email de Slack del supervisor (users.slack_email,
-- migración 055) sigue en uso para ese DM.
DROP TABLE IF EXISTS slack_absence_alerts;
