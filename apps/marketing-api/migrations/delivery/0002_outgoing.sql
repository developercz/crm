-- Brána odesílání (ADR-276 až ADR-278): fronta a evidence zpráv s deduplikací, normalizované události poskytovatele,
-- denní čítače, stav nahřívání a stav odesílacích domén. Bez adres a bez obsahu zpráv, adresa příjemce jen jako otisk HMAC.
-- Tabulka delivery.messages z migrace 0001 se od M6 nezapisuje (její omezení druhu nejde rozšířit aditivně), data v ní
-- nevznikla, protože Marketing nebyl nasazený (ADR-248 bod 4).

-- Fronta a evidence odchozích zpráv. dedupe_key je jedinečný na tenanta, takže tutéž zprávu nejde zařadit dvakrát.
-- Stav sending se zapíše a potvrdí před voláním poskytovatele. Zpráva, u které nevíme, zda ji poskytovatel přijal,
-- je uncertain a znovu se pošle až po lhůtě bez události send (SES nemá idempotentní klíč, ADR-276).
CREATE TABLE delivery.outgoing (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL,
  dedupe_key text NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 200),
  stream text NOT NULL CHECK (stream IN ('transactional', 'bulk')),
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$'),
  subscriber_id uuid,
  purpose_key text,
  ref_id uuid,
  params jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'uncertain', 'sent', 'skipped', 'failed')),
  skip_reason text,
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  usage_day date,
  email_hash bytea,
  provider_message_id text,
  last_error_code text,
  outcome text CHECK (outcome IN ('delivered', 'bounced', 'complained', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  sending_at timestamptz,
  sent_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, dedupe_key),
  -- Obchodní sdělení má vždy odběratele a účel, aby šlo před odesláním ověřit souhlas (ADR-277).
  CHECK (purpose_key IS NULL OR subscriber_id IS NOT NULL)
);
CREATE INDEX outgoing_due ON delivery.outgoing (tenant_id, stream, available_at) WHERE status = 'queued';
CREATE INDEX outgoing_inflight ON delivery.outgoing (tenant_id, lease_until) WHERE status IN ('sending', 'uncertain');
CREATE INDEX outgoing_provider ON delivery.outgoing (tenant_id, provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX outgoing_sent ON delivery.outgoing (tenant_id, sent_at) WHERE status = 'sent';
SELECT platform.enable_tenant_isolation('delivery.outgoing');

-- Normalizované události poskytovatele jen s kódy. Id události je id zprávy poskytovatele s typem, opakované doručení
-- téže události se zahodí (ADR-275).
CREATE TABLE delivery.events (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  provider_event_id text NOT NULL,
  message_id uuid,
  stream text CHECK (stream IN ('transactional', 'bulk')),
  type text NOT NULL CHECK (type IN ('send', 'delivered', 'hard_bounce', 'soft_bounce', 'complaint', 'complaint_not_spam', 'rejected', 'delivery_delay')),
  subtype text,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, provider_event_id)
);
CREATE INDEX events_rate ON delivery.events (tenant_id, type, occurred_at);
SELECT platform.enable_tenant_isolation('delivery.events');

-- Denní spotřeba odeslání po proudech, den podle pásma tenanta (ADR-163 bod 5).
CREATE TABLE delivery.daily_usage (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  day date NOT NULL,
  stream text NOT NULL CHECK (stream IN ('transactional', 'bulk')),
  sent integer NOT NULL DEFAULT 0 CHECK (sent >= 0),
  PRIMARY KEY (tenant_id, day, stream)
);
SELECT platform.enable_tenant_isolation('delivery.daily_usage');

-- Nahřívání a reputace hromadného proudu tenanta (ADR-278). day_index roste jen po dnech s odesláním ve stavu active.
-- evaluated_since je začátek okna reputace po ručním obnovení, aby staré odrazy obnovení hned nezastavily.
CREATE TABLE delivery.warmup (
  tenant_id uuid PRIMARY KEY REFERENCES tenants.tenants (id),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'slowed', 'paused')),
  reason text CHECK (reason IN ('bounce_rate', 'complaint_rate', 'manual', 'provider_account')),
  started_on date,
  current_day date,
  day_index integer NOT NULL DEFAULT 0 CHECK (day_index >= 0),
  evaluated_since timestamptz,
  bounce_rate numeric,
  complaint_rate numeric,
  sample integer NOT NULL DEFAULT 0,
  evaluated_at timestamptz,
  changed_at timestamptz NOT NULL DEFAULT now(),
  changed_by uuid,
  version integer NOT NULL DEFAULT 1
);
SELECT platform.enable_tenant_isolation('delivery.warmup');

-- Poslední kontrola odesílacích domén u poskytovatele (DKIM, vlastní MAIL FROM, ověření), jen stav bez tajemství.
CREATE TABLE delivery.sender_domains (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  domain text NOT NULL,
  stream text NOT NULL CHECK (stream IN ('transactional', 'bulk')),
  verified boolean NOT NULL DEFAULT false,
  dkim text NOT NULL CHECK (dkim IN ('verified', 'pending', 'failed')),
  mail_from text NOT NULL CHECK (mail_from IN ('verified', 'pending', 'failed', 'not_configured')),
  error_code text,
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, stream)
);
SELECT platform.enable_tenant_isolation('delivery.sender_domains');
