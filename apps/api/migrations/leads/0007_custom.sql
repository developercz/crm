-- Hodnoty vlastních polí leadu (ADR-196, ADR-197). Konstantní výchozí hodnota nepřepisuje tabulku, migrace je aditivní a online
-- stejně jako custom u firem a kontaktů. Hodnoty ověřuje API podle metadat v platform.custom_fields.
SET LOCAL lock_timeout = '5s';
ALTER TABLE leads.leads ADD COLUMN custom jsonb NOT NULL DEFAULT '{}';
