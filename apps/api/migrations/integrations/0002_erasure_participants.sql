-- Externí účastníci výmazu (ADR-232, ADR-233). Integrační klient s příznakem erasure_participant dostává události výmazu
-- bez ohledu na rozsah dat a potvrzuje výmaz ve své aplikaci. Oznámení drží jen id žádosti a id zahrnutých záznamů,
-- žádný osobní údaj, kód důvodu ani žadatele. Modul integrations ho zapisuje odběratelem událostí výmazu, žádosti
-- modulu soukromí nečte (ADR-35, ADR-37). Nový sloupec s výchozí hodnotou a nové tabulky, migrace je aditivní a online.
ALTER TABLE integrations.clients ADD COLUMN erasure_participant boolean NOT NULL DEFAULT false;

CREATE TABLE integrations.erasure_notices (
  request_id uuid PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('locked', 'released', 'completed')),
  release_cause text CHECK (release_cause IS NULL OR release_cause IN ('rejected', 'withdrawn')),
  -- Jen typy a id zahrnutých kontaktů a leadů, stejně jako included_records žádosti (ADR-89).
  records jsonb NOT NULL,
  locked_at timestamptz NOT NULL,
  released_at timestamptz,
  completed_at timestamptz,
  CHECK ((status = 'released') = (release_cause IS NOT NULL)),
  CHECK (status <> 'completed' OR completed_at IS NOT NULL)
);

-- Účast klienta na žádosti zachycená při zámku. pending čeká na dokončení výmazu, due na potvrzení, not_required po zamítnutí
-- nebo stažení. updated_at se mění se změnou oznámení i potvrzení, podle něj klient dohledává oznámení (updated_since).
CREATE TABLE integrations.erasure_confirmations (
  request_id uuid NOT NULL REFERENCES integrations.erasure_notices (request_id),
  client_id uuid NOT NULL REFERENCES integrations.clients (id),
  status text NOT NULL CHECK (status IN ('pending', 'due', 'confirmed', 'not_required')),
  due_at timestamptz,
  confirmed_at timestamptz,
  counts jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id, client_id),
  CHECK (status <> 'due' OR due_at IS NOT NULL),
  CHECK ((status = 'confirmed') = (confirmed_at IS NOT NULL))
);
CREATE INDEX erasure_confirmations_client ON integrations.erasure_confirmations (client_id, updated_at, request_id);
CREATE INDEX erasure_confirmations_overdue ON integrations.erasure_confirmations (due_at) WHERE status = 'due';
