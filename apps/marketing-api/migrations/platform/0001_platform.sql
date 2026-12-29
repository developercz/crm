-- Platforma Marketingu: tenant transakce, izolace tenantů přes Row Level Security, fronty inbox a outbox a běhy úloh (ADR-229, ADR-135).
CREATE SCHEMA IF NOT EXISTS platform;

-- Tenant nastavený v transakci přes set_config('marketing.tenant_id', id, true). Bez nastavení vrací NULL a žádný řádek
-- s tenant_id podmínkou neprojde, takže dotaz bez tenanta nevrátí nic.
CREATE FUNCTION platform.current_tenant() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('marketing.tenant_id', true), '')::uuid $$;

-- Zapne izolaci tabulky s daty: RLS zapnutá i pro vlastníka tabulky (FORCE) a jediná politika podle tenanta.
CREATE FUNCTION platform.enable_tenant_isolation(t regclass) RETURNS void
  LANGUAGE plpgsql
  AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = platform.current_tenant()) WITH CHECK (tenant_id = platform.current_tenant())', t);
END
$$;

-- Outbox: zprávy pro worker zapsané v transakci změny. Lease přes SKIP LOCKED, dead letter po vyčerpání pokusů (ADR-135).
CREATE TABLE platform.outbox (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'dead')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  last_error_code text,
  correlation_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX outbox_due ON platform.outbox (tenant_id, available_at) WHERE status = 'pending';
SELECT platform.enable_tenant_isolation('platform.outbox');

-- Inbox: tenké webhooky z CRM a události poskytovatele. Duplicita podle id odesílatele (webhook-id) se zahodí (ADR-25, ADR-224).
-- Payload je tenké doručení bez osobních údajů, last_error_code jen kód (ADR-142).
CREATE TABLE platform.inbox (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  source text NOT NULL CHECK (source IN ('crm', 'provider')),
  sender_event_id text NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'dead', 'ignored')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  last_error_code text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, source, sender_event_id)
);
CREATE INDEX inbox_due ON platform.inbox (tenant_id, available_at) WHERE status = 'pending';
SELECT platform.enable_tenant_isolation('platform.inbox');

-- Plán úloh workeru po tenantech.
CREATE TABLE platform.job_runs (
  tenant_id uuid NOT NULL,
  job text NOT NULL,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  last_started_at timestamptz,
  last_finished_at timestamptz,
  last_error_code text,
  lease_until timestamptz,
  PRIMARY KEY (tenant_id, job)
);
SELECT platform.enable_tenant_isolation('platform.job_runs');
