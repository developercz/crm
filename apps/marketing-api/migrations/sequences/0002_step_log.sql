-- Historie kroků řad od M11 (ADR-315). Tabulka run_steps má výčty druhu a výsledku kroku jako kontroly, které nejde
-- rozšířit aditivně, a nový krok zápisu skóre by do ní nešel zapsat. Nové záznamy proto jdou sem s kontrolou tvaru
-- kódu místo výčtu. Druh a výsledek hlídá kontrakt a sdílený balíček @crm/sequences. run_steps zůstává jen pro čtení
-- starších záznamů a čtení historie spojuje obě tabulky se stejným klíčem.
CREATE TABLE sequences.step_log (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  run_id uuid NOT NULL,
  step_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome ~ '^[a-z][a-z_]{0,29}$'),
  sequence_id uuid NOT NULL,
  version integer NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z_]{0,29}$'),
  detail_code text CHECK (detail_code IS NULL OR detail_code ~ '^[a-z][a-z0-9_]{0,59}$'),
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id, step_id, outcome),
  FOREIGN KEY (tenant_id, run_id) REFERENCES sequences.runs (tenant_id, id)
);
CREATE INDEX step_log_sequence ON sequences.step_log (tenant_id, sequence_id, version, step_id);
SELECT platform.enable_tenant_isolation('sequences.step_log');
