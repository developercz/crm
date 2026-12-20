-- Feature flagy a kill switch modulů (ADR-34, ADR-137). Klíč module.<id> je kill switch modulu, feature.<klíč> funkční flag.
-- Řádek vzniká až první změnou, chybějící řádek znamená výchozí hodnotu z registru modulů a katalogu v kontraktu.
-- Zapisuje jen funkce platformy writeFeatureFlag, která v téže transakci volá settingsChanged (ADR-136, ADR-139).
-- Důvod změny je jen v auditu, stejně jako u politik.
CREATE TABLE platform.feature_flags (
  key text PRIMARY KEY CHECK (key ~ '^(module|feature)\.[a-z][a-z0-9_]*$'),
  enabled boolean NOT NULL,
  version integer NOT NULL,
  changed_by uuid,
  changed_at timestamptz
);
