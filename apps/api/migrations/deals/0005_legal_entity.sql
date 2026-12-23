-- Právní subjekt jako dimenze dat (ADR-176). Online stejně jako u firem a kontaktů: konstantní výchozí hodnota výchozího
-- subjektu bez přepisu tabulky a cizí klíč do jádra NOT VALID (ADR-35). Ověří ho další migrace ve vlastní transakci.
SET LOCAL lock_timeout = '5s';
ALTER TABLE deals.deals ADD COLUMN legal_entity_id uuid NOT NULL DEFAULT 'e0000000-0000-4000-8000-000000000001';
ALTER TABLE deals.deals ADD CONSTRAINT deals_legal_entity_fk FOREIGN KEY (legal_entity_id) REFERENCES core.legal_entities (id) NOT VALID;
