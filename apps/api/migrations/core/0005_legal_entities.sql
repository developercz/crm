-- Právní subjekt jako dimenze dat (ADR-176). Subjekty vlastní jádro, protože cizí klíče smějí vést jen do jádra (ADR-35)
-- a na subjekt se odkazují firmy a kontakty jádra i leady a obchody. G0 zakládá jediný výchozí subjekt, správa více
-- subjektů přibude s G1.
-- Migrace je online. Tabulka subjektů je nová. Sloupec legal_entity_id vzniká s konstantní výchozí hodnotou, takže Postgres
-- jen zapíše výchozí hodnotu do katalogu a tabulku nepřepisuje (bez dávkového doplňování a bez dlouhého zámku). Výchozí
-- hodnota zůstává, aby zápis podů staré verze během rolling deploy prošel. Kód nové verze subjekt zapisuje vždy výslovně.
-- Cizí klíč vzniká NOT VALID bez kontroly existujících řádků a ověří ho až další migrace ve vlastní transakci se zámkem,
-- který neblokuje čtení ani zápis. lock_timeout zastaví migraci místo toho, aby čekající zámek zablokoval provoz.
SET LOCAL lock_timeout = '5s';

CREATE TABLE core.legal_entities (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  -- Kód země ISO 3166-1 alpha-2. Seznam podporovaných zemí je rozhodnutí vlastníka, ne pravidlo databáze.
  country char(2) NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  -- Měna firmy ISO 4217, do které se v G2 přepočítávají reporty subjektu.
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  default_locale text NOT NULL CHECK (default_locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  -- Název časového pásma IANA, například Europe/Prague.
  time_zone text NOT NULL CHECK (time_zone ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+){0,2}$'),
  is_default boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Výchozí subjekt nesmí být archivovaný, jinak by nové záznamy neměly kam patřit.
  CHECK (NOT is_default OR status = 'active')
);
-- Výchozí subjekt je nejvýš jeden.
CREATE UNIQUE INDEX legal_entities_default ON core.legal_entities (is_default) WHERE is_default;

-- Výchozí subjekt s pevným id. Stejné id je výchozí hodnotou sloupců legal_entity_id.
INSERT INTO core.legal_entities (id, name, country, currency, default_locale, time_zone, is_default)
VALUES ('e0000000-0000-4000-8000-000000000001', 'Výchozí právní subjekt', 'CZ', 'CZK', 'cs-CZ', 'Europe/Prague', true);

ALTER TABLE core.accounts ADD COLUMN legal_entity_id uuid NOT NULL DEFAULT 'e0000000-0000-4000-8000-000000000001';
ALTER TABLE core.accounts ADD CONSTRAINT accounts_legal_entity_fk FOREIGN KEY (legal_entity_id) REFERENCES core.legal_entities (id) NOT VALID;

ALTER TABLE core.contacts ADD COLUMN legal_entity_id uuid NOT NULL DEFAULT 'e0000000-0000-4000-8000-000000000001';
ALTER TABLE core.contacts ADD CONSTRAINT contacts_legal_entity_fk FOREIGN KEY (legal_entity_id) REFERENCES core.legal_entities (id) NOT VALID;
