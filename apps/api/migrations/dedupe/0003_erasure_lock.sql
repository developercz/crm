-- Odkládání příchozích dat během zámku výmazu (ADR-89, ADR-95, ADR-98). Tabulky drží jen identifikátory, žádné osobní údaje.

-- Zahrnuté záznamy neukončené žádosti o výmaz podle privacy.erasure_lock_acquired a fáze 1 výmazu.
-- Klíč obsahuje žádost, aby pozdě doručené uvolnění jedné žádosti nesmazalo zámek jiné.
CREATE TABLE dedupe.erasure_locks (
  record_type text NOT NULL CHECK (record_type IN ('contact', 'lead')),
  record_id uuid NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (record_type, record_id, request_id)
);
CREATE INDEX erasure_locks_request ON dedupe.erasure_locks (request_id);

-- Shody odložené kvůli zámku. Snímek příchozích údajů se neukládá, po uvolnění se vezme aktuální stav.
CREATE TABLE dedupe.deferred_pairs (
  entity_type text NOT NULL CHECK (entity_type IN ('contact', 'lead')),
  record_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity_type, record_id, candidate_id)
);
CREATE INDEX deferred_pairs_request ON dedupe.deferred_pairs (request_id);

-- Výsledek uvolnění zámku žádosti: počet zahozených a zpracovaných odložených shod (ADR-98).
-- Řádek zároveň značí, že uvolnění proběhlo, takže pozdě doručený zámek se už nezapíše.
CREATE TABLE dedupe.erasure_results (
  request_id uuid PRIMARY KEY,
  cause text NOT NULL CHECK (cause IN ('completed', 'rejected', 'withdrawn')),
  discarded integer NOT NULL DEFAULT 0 CHECK (discarded >= 0),
  processed integer NOT NULL DEFAULT 0 CHECK (processed >= 0),
  released_at timestamptz NOT NULL DEFAULT now()
);
