-- 059: PeopleForce leave details (peopleforce-leave-details) — additive.
--
-- La tabla peopleforce_leaves (058) guardaba solo el rango/tipo para el
-- merge del timeline. El modal de detalle PF necesita además el comentario,
-- las aprobaciones y los adjuntos del payload real: se agregan 4 columnas.
-- approvals_json/attachments_json guardan arrays JSON (ver
-- lib/services/peopleforce.ts: approvals [{id, fullName, state}], attachments
-- [{filename, url, expires_at}]). El filtrado de Pamela (331174) se hace al
-- MOSTRAR, nunca al guardar: el espejo conserva el array completo.
ALTER TABLE peopleforce_leaves ADD COLUMN employee_name TEXT;
ALTER TABLE peopleforce_leaves ADD COLUMN comment TEXT;
ALTER TABLE peopleforce_leaves ADD COLUMN approvals_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE peopleforce_leaves ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';
