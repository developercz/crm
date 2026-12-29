-- Směr komunikace aktivity z pohledu firmy (ADR-236): inbound od kontaktu nebo leadu, outbound od firmy, null u poznámky
-- a tam, kde ho zdroj nezná. Integrace podle něj pozná odpověď kontaktu, například Marketing zastaví řadu.
-- Nulovatelný sloupec na partitionované tabulce se propíše do všech partition bez přepisu dat, migrace je aditivní a online.
ALTER TABLE activities.activities ADD COLUMN direction text CHECK (direction IS NULL OR direction IN ('inbound', 'outbound'));
