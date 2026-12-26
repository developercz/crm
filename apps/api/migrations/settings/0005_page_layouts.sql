-- Rozložení detailu a formulářů firem, kontaktů, leadů a obchodů (ADR-202). Rozložení čte a zapisuje jen modul nastavení,
-- je to ovládání bez vlivu na oprávnění a data. Sekce a pole jsou JSON ověřený při uložení proti katalogu polí.
-- Roli jde přiřadit jen jedno aktivní rozložení entity a entita má nejvýš jedno výchozí rozložení, hlídají to i indexy níže.
-- Nová tabulka, migrace je aditivní a online.
CREATE TABLE settings.page_layouts (
  id uuid PRIMARY KEY,
  entity text NOT NULL CHECK (entity IN ('account', 'contact', 'lead', 'deal')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  is_default boolean NOT NULL DEFAULT false,
  roles text[] NOT NULL DEFAULT '{}',
  priority integer NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 1000),
  sections jsonb NOT NULL,
  version integer NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_by uuid,
  changed_at timestamptz,
  CHECK (status = 'active' OR (NOT is_default AND cardinality(roles) = 0))
);
CREATE UNIQUE INDEX page_layouts_one_default ON settings.page_layouts (entity) WHERE is_default;
-- Přiřazení role rozložení entity, jedna role nejvýš jednomu aktivnímu rozložení.
CREATE TABLE settings.page_layout_roles (
  entity text NOT NULL,
  role text NOT NULL,
  layout_id uuid NOT NULL REFERENCES settings.page_layouts (id),
  PRIMARY KEY (entity, role)
);
