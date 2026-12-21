-- Odkazy převedených leadů zdroje (C7, ADR-143). Převedený lead Salesforce se nepřevádí jako lead, jen jako odkaz z id leadu
-- ve zdroji na kontakt, firmu a obchod, na které ve zdroji převedl. Aktivity a úkoly s vazbou na převedený lead se přes něj
-- navážou na převedený kontakt. Řádek nese jen id záznamů ve zdroji bez hodnot polí. id kontaktu může identifikovat osobu,
-- proto výmaz kontaktu nebo leadu řádek smaže (fáze výmazu modulu import, ADR-107).
-- Odkaz je zrcadlo zdroje, ne záznam CRM, a zapisuje ho zkušební i ostrý běh, aby zkušební běh navázal aktivity stejně.
CREATE TABLE import.lead_conversions (
  system text NOT NULL CHECK (length(system) BETWEEN 1 AND 120),
  lead_id text NOT NULL CHECK (length(lead_id) BETWEEN 1 AND 200),
  contact_id text CHECK (contact_id IS NULL OR length(contact_id) <= 200),
  account_id text CHECK (account_id IS NULL OR length(account_id) <= 200),
  deal_id text CHECK (deal_id IS NULL OR length(deal_id) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (system, lead_id)
);
CREATE INDEX lead_conversions_contact ON import.lead_conversions (system, contact_id) WHERE contact_id IS NOT NULL;
