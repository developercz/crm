-- Časové pásmo uživatele (ADR-178). Null znamená pásmo právního subjektu, v G0 výchozího subjektu (ADR-176).
-- Pásmo určuje pracovní den a pracovní dobu lhůt, které uživatel řeší,.
ALTER TABLE platform.user_preferences ADD COLUMN time_zone text CHECK (time_zone IS NULL OR time_zone ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+){0,2}$');
