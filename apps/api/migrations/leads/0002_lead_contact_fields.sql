-- Údaje leadu mají stejná omezení jako kontakt, aby z nich konverze kontakt vždy založila (ADR-128).
-- NOT VALID platí pro nové a měněné řádky a nečte existující data.
ALTER TABLE leads.leads ADD CONSTRAINT leads_first_name_length CHECK (first_name IS NULL OR length(first_name) <= 100) NOT VALID;
ALTER TABLE leads.leads ADD CONSTRAINT leads_last_name_length CHECK (length(last_name) <= 100) NOT VALID;
ALTER TABLE leads.leads ADD CONSTRAINT leads_phone_e164 CHECK (phone IS NULL OR phone ~ '^\+[0-9]{6,15}$') NOT VALID;
