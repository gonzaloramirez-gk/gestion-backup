-- Rollback de 122_captcha_bot_ranking_enabled.sql.
ALTER TABLE captcha_bot_config DROP COLUMN ranking_enabled;
