-- Výmaz v Marketingu (ADR-225). Záznam bez osobních údajů, deník výmazů je v samostatném bucketu (ADR-148, ADR-244).
CREATE SCHEMA IF NOT EXISTS privacy;

CREATE TABLE privacy.erasures (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  request_id uuid,
  origin text NOT NULL CHECK (origin IN ('crm', 'journal_replay')),
  subscriber_ids uuid[] NOT NULL,
  counts jsonb NOT NULL,
  journal_entry_id uuid NOT NULL,
  erased_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX erasures_journal_entry ON privacy.erasures (tenant_id, journal_entry_id);
SELECT platform.enable_tenant_isolation('privacy.erasures');
