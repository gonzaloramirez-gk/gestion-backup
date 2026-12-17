-- 126: segundo proveedor de geolocalización del login (ipwho.is) en login_logs.
--
-- IPinfo e ipwho.is se consultan EN PARALELO en el login; cada proveedor
-- persiste en sus columnas (nullable, best-effort como la 108) para mostrarlos
-- lado a lado en las vistas de accesos. Filas viejas quedan en NULL = sin dato.
ALTER TABLE login_logs ADD COLUMN ipwho_country TEXT;
ALTER TABLE login_logs ADD COLUMN ipwho_asn TEXT;
ALTER TABLE login_logs ADD COLUMN ipwho_org TEXT;
ALTER TABLE login_logs ADD COLUMN ipwho_location TEXT;
