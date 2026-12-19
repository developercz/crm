-- Stav uživatele z Keycloaku (ADR-138, ADR-150). Úloha platform.user_status_sync čte stav přes Admin API
-- a zakázaného nebo smazaného uživatele označí active false. Přihlášení stav nepřepíše.
-- status_checked_at je čas poslední úspěšné kontroly, podle něj úloha bere dávku s nejstarší kontrolou.
ALTER TABLE platform.users ADD COLUMN status_checked_at timestamptz;
ALTER TABLE platform.users ADD COLUMN deactivated_at timestamptz;
ALTER TABLE platform.users ADD COLUMN deactivation_cause text CHECK (deactivation_cause IN ('disabled', 'deleted'));
CREATE INDEX users_status_checked ON platform.users (status_checked_at NULLS FIRST, id);
