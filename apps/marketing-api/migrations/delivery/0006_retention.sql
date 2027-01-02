-- Uchování brány odesílání (ADR-326, ADR-328). Zpráva v konečném stavu (sent, skipped, failed) a událost poskytovatele
-- se mažou po delivery_retention_days. Lhůta běží od poslední změny zprávy: čas přijetí poskytovatelem, převzetí
-- k odeslání, nebo splatnost, kterou posouvá každý odklad i vynechání. Výsledky zpráv s odkazem (přehled kampaně, ADR-287)
-- se ve stejném příkazu jako smazání přičtou do souhrnu. Souhrn nese jen druh, odkaz, výsledek a počet, bez odběratele,
-- adresy a id zprávy. Index v transakci migrace, Marketing zatím nemá nasazená data (ADR-248 bod 4).
CREATE TABLE delivery.outgoing_summaries (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$'),
  ref_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('delivered', 'bounced', 'complained', 'rejected')),
  count integer NOT NULL CHECK (count > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind, ref_id, outcome)
);
SELECT platform.enable_tenant_isolation('delivery.outgoing_summaries');

CREATE INDEX outgoing_finished ON delivery.outgoing (tenant_id, (greatest(available_at, sending_at, sent_at))) WHERE status IN ('sent', 'skipped', 'failed');
CREATE INDEX events_occurred ON delivery.events (tenant_id, occurred_at);
CREATE INDEX soft_bounces_occurred ON delivery.soft_bounces (tenant_id, occurred_at);
CREATE INDEX doi_daily_day ON delivery.doi_daily (tenant_id, day);
