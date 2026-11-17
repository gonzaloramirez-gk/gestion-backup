-- Rollback 123: drop del roll-up diario de captcha.
-- Los datos del roll-up son derivables del crudo mientras el crudo exista; si
-- ya se purgó, este DROP los pierde.
DROP TABLE IF EXISTS captcha_user_day_stats;
