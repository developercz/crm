-- Identifikace odesílatele pro patičku obchodního sdělení (§ 7 odst. 4 zákona 480/2004 Sb., ADR-260). Jeden řádek na tenanta.
CREATE TABLE settings.sender_identity (
  tenant_id uuid PRIMARY KEY REFERENCES tenants.tenants (id),
  legal_name text NOT NULL CHECK (length(legal_name) BETWEEN 1 AND 200),
  address text NOT NULL CHECK (length(address) BETWEEN 1 AND 300),
  registration text CHECK (registration IS NULL OR length(registration) BETWEEN 1 AND 300),
  version integer NOT NULL DEFAULT 1,
  changed_by uuid,
  changed_at timestamptz NOT NULL DEFAULT now()
);
SELECT platform.enable_tenant_isolation('settings.sender_identity');
