-- Rechazo eliminado como estado (decisión con la PM): el único resultado no
-- aprobado es CANCELADO — libera las semanas de la célula y no cuenta contra
-- el máximo del usuario. Los pedidos rechazados existentes pasan a cancelados.
UPDATE vacation_requests
SET cancelled_at = COALESCE(cancelled_at, updated_at)
WHERE (status_supervisor = 'rejected' OR status_pm = 'rejected')
  AND cancelled_at IS NULL;