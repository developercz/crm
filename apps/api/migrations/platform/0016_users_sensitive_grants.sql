-- Čítač získaných citlivých oprávnění uživatele (ADR-90). Zvyšuje se v téže transakci, která zapíše audit a událost
-- user.sensitive_access_changed, o počet nově získaných oprávnění. Nikdy se nesnižuje a řádky platform.users se nemažou,
-- takže součet je monotónní a metrika crm_sensitive_access_grants_total z něj přežije restart podů i rolling deploy.
-- Staré pody při rolling deploy sloupec nezapisují a výchozí 0 platí i pro uživatele z doby před migrací.
ALTER TABLE platform.users ADD COLUMN sensitive_grants bigint NOT NULL DEFAULT 0
  CONSTRAINT users_sensitive_grants_nonnegative CHECK (sensitive_grants >= 0);
