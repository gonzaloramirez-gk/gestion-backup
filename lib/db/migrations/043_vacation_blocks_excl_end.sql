-- Vacation blocks excl_end (043) — regla del usuario: el corrimiento por
-- feriado agrega días al final del bloque (lun feriado → mar..lun siguiente);
-- esos días "prestados" NO bloquean a la célula. `excl_end` es el último día
-- que el bloque BLOQUEA (end_date - días de corrimiento). Sin corrección
-- excl_end = end_date.
--
-- Backfill conservador: las filas existentes siguen bloqueando el bloque
-- completo (end_date); las filas nuevas escriben excl_end calculado.
ALTER TABLE vacation_blocks ADD COLUMN excl_end TEXT;
UPDATE vacation_blocks SET excl_end = end_date;