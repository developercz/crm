-- Aktivní uživatelé CRM z GET /v1/users pro Reply-To na vlastníka záznamu v e-mailech řad (ADR-306). Drží se jen id
-- a pracovní adresa, neaktivní uživatel z tabulky při dalším načtení zmizí.
CREATE TABLE crm_connector.users (
  tenant_id uuid NOT NULL REFERENCES tenants.tenants (id),
  id uuid NOT NULL,
  email text NOT NULL,
  synced_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
SELECT platform.enable_tenant_isolation('crm_connector.users');
