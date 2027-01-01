-- Připnutí verzí šablon publikovanými verzemi řad (ADR-261, ADR-301). Omezení druhu v templates.version_pins nejde
-- rozšířit aditivně, proto samostatná tabulka se stejným cizím klíčem bez kaskády. ref_id je id verze řady.
CREATE TABLE templates.sequence_pins (
  tenant_id uuid NOT NULL,
  template_id uuid NOT NULL,
  version integer NOT NULL,
  ref_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, template_id, version, ref_id),
  FOREIGN KEY (tenant_id, template_id, version) REFERENCES templates.template_versions (tenant_id, template_id, version) ON DELETE RESTRICT
);
SELECT platform.enable_tenant_isolation('templates.sequence_pins');
