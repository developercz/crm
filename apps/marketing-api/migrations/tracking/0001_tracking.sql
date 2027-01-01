-- Měření otevření a kliků jen se souhlasem s měřením (ADR-227 bod 5, ADR-292 až ADR-297). Adresa, IP adresa ani
-- user agent se neukládají. Cizí klíče jen uvnitř schématu, zpráva brány odesílání je odkaz bez cizího klíče (ADR-35).
CREATE SCHEMA IF NOT EXISTS tracking;

-- Měřená zpráva: příjemce měl v okamžiku složení souhlas s měřením. subscriber_id se vynuluje odpojením (odvolání
-- souhlasu, výmaz, uplynutí uchování událostí), pak zpráva nic nezapisuje a odkazy jen přesměrují (ADR-295, ADR-296).
CREATE TABLE tracking.messages (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  message_id uuid NOT NULL,
  subscriber_id uuid,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$'),
  ref_id uuid NOT NULL,
  composed_at timestamptz NOT NULL DEFAULT now(),
  summarized_at timestamptz,
  PRIMARY KEY (tenant_id, message_id),
  CHECK ((summarized_at IS NULL) = (subscriber_id IS NOT NULL))
);
CREATE INDEX messages_subscriber ON tracking.messages (tenant_id, subscriber_id) WHERE subscriber_id IS NOT NULL;
CREATE INDEX messages_ref ON tracking.messages (tenant_id, kind, ref_id) WHERE summarized_at IS NULL;
CREATE INDEX messages_composed ON tracking.messages (tenant_id, composed_at);
SELECT platform.enable_tenant_isolation('tracking.messages');

-- Cíl odkazu uložený při složení zprávy. Přesměrování jde jen sem, cíl se z tokenu ani z adresy nebere (ADR-293).
-- Adresy odkazů šablona nesmí skládat z proměnných, takže cíl osobní údaj příjemce nenese (ADR-259).
CREATE TABLE tracking.links (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  message_id uuid NOT NULL,
  idx smallint NOT NULL CHECK (idx BETWEEN 1 AND 1000),
  link_id text NOT NULL CHECK (length(link_id) BETWEEN 1 AND 100),
  url text NOT NULL CHECK (url ~ '^https://' AND length(url) <= 2000),
  PRIMARY KEY (tenant_id, message_id, idx),
  FOREIGN KEY (tenant_id, message_id) REFERENCES tracking.messages (tenant_id, message_id) ON DELETE CASCADE
);
SELECT platform.enable_tenant_isolation('tracking.links');

-- Událost měření. classification označí strojové otevření (machine) a podezřelý klik skeneru (suspected_bot), signals
-- jsou kódy heuristik (ADR-294). Rozpoznaná událost se uloží, nezahazuje se.
CREATE TABLE tracking.events (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL,
  subscriber_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('open', 'click')),
  link_idx smallint,
  classification text NOT NULL,
  signals text[] NOT NULL DEFAULT '{}',
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES tracking.messages (tenant_id, message_id) ON DELETE CASCADE,
  CHECK ((type = 'click') = (link_idx IS NOT NULL)),
  CHECK ((type = 'open' AND classification IN ('human', 'machine')) OR (type = 'click' AND classification IN ('human', 'suspected_bot'))),
  CHECK (signals <@ ARRAY['apple_proxy', 'prefetch_header', 'scanner_user_agent', 'scanner_timing', 'scanner_burst', 'head_request']::text[])
);
CREATE INDEX events_message ON tracking.events (tenant_id, message_id, occurred_at);
-- Počítaná pole zapojení pro segmenty jen z lidských událostí (ADR-297).
CREATE INDEX events_subscriber_human ON tracking.events (tenant_id, subscriber_id, type, occurred_at) WHERE classification = 'human';
SELECT platform.enable_tenant_isolation('tracking.events');

-- Souhrn bez identifikátorů osob po odpojení zpráv (uchování, odvolání, výmaz). Jen počty na kampaň (ADR-296).
CREATE TABLE tracking.summaries (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  kind text NOT NULL,
  ref_id uuid NOT NULL,
  messages integer NOT NULL DEFAULT 0 CHECK (messages >= 0),
  opens_total integer NOT NULL DEFAULT 0 CHECK (opens_total >= 0),
  opens_unique integer NOT NULL DEFAULT 0 CHECK (opens_unique >= 0),
  opens_machine integer NOT NULL DEFAULT 0 CHECK (opens_machine >= 0),
  clicks_total integer NOT NULL DEFAULT 0 CHECK (clicks_total >= 0),
  clicks_unique integer NOT NULL DEFAULT 0 CHECK (clicks_unique >= 0),
  clicks_suspected_bot integer NOT NULL DEFAULT 0 CHECK (clicks_suspected_bot >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind, ref_id)
);
SELECT platform.enable_tenant_isolation('tracking.summaries');
