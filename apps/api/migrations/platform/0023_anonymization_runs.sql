-- Ověřené anonymizace kopie databáze pro sandbox (ADR-213). Řádek zapíše nástroj anonymize-cli ve stejné transakci jako
-- anonymizaci, a jen když ověření nenašlo žádnou původní hodnotu. API s CRM_REQUIRE_ANONYMIZED=true bez něj nenastartuje.
-- Hodnoty ani klíč náhrady se neukládají.
CREATE TABLE platform.anonymization_runs (
  id uuid PRIMARY KEY,
  finished_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL CHECK (status IN ('verified')),
  tables integer NOT NULL,
  columns integer NOT NULL,
  rows integer NOT NULL,
  violations jsonb NOT NULL DEFAULT '[]'
);
