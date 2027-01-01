-- Zdroj leadu marketing (ADR-317). Lead, který při předání založí aplikace Marketing, nese zdroj marketing. Původní
-- kontrola výčtu zdrojů se ruší jako jmenovaná výjimka z aditivních migrací s kontrolním součtem stejně jako u měny obchodu
-- (ADR-182): uvolnění kontroly neztrácí data a pody staré verze během rolling deploy zapisují jen původní hodnoty, které
-- nová kontrola přijme. Nová kontrola vzniká NOT VALID bez čtení tabulky a ověří ji další migrace ve vlastní transakci.
SET LOCAL lock_timeout = '5s';
ALTER TABLE leads.leads ADD CONSTRAINT leads_source_values CHECK (source IN ('web', 'eshop', 'manual', 'import', 'referral', 'marketing')) NOT VALID;
ALTER TABLE leads.leads DROP CONSTRAINT leads_source_check;
