-- 108_login_ip_intel.sql — inteligencia de IP por login (IPinfo + IPLogs).
--
-- Por cada login se guarda lo que aporta cada proveedor:
--   * IPinfo  → país, ASN y organización/proveedor de la IP.
--   * IPLogs  → veredicto de VPN/proxy (is_vpn, is_proxy, verdict, score,
--               confidence, señales que matchearon, request_id).
--   * Combinado → ip_risk, la clasificación final ('none' | 'suspicious' | 'vpn').
--
-- Todas las columnas son NULLABLE a propósito: el enriquecimiento corre en el
-- after() del callback OAuth (best-effort) y una fila sin datos de IP sigue
-- siendo un login válido. No se toca ninguna columna existente.
ALTER TABLE login_logs ADD COLUMN ip_country TEXT;
ALTER TABLE login_logs ADD COLUMN ip_asn TEXT;
ALTER TABLE login_logs ADD COLUMN ip_org TEXT;
ALTER TABLE login_logs ADD COLUMN ip_is_vpn INTEGER;
ALTER TABLE login_logs ADD COLUMN ip_is_proxy INTEGER;
ALTER TABLE login_logs ADD COLUMN ip_verdict TEXT;
ALTER TABLE login_logs ADD COLUMN ip_score REAL;
ALTER TABLE login_logs ADD COLUMN ip_confidence REAL;
-- JSON array con los `type` de las señales MATCHED de IPLogs (traza, no decisión).
ALTER TABLE login_logs ADD COLUMN ip_signals TEXT;
ALTER TABLE login_logs ADD COLUMN ip_request_id TEXT;
-- Clasificación final combinada: 'none' | 'suspicious' | 'vpn'.
ALTER TABLE login_logs ADD COLUMN ip_risk TEXT;
