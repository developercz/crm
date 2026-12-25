-- Měny obchodu podle politiky allowed_currencies (ADR-181). Databáze hlídá jen formát kódu ISO 4217, které měny jsou povolené,
-- rozhoduje politika v aplikaci. Původní kontrola na CZK a EUR se ruší jako jmenovaná výjimka z aditivních migrací s kontrolním
-- součtem (ADR-182): uvolnění kontroly neztrácí data a pody staré verze během rolling deploy zapisují jen CZK a EUR, které nová
-- kontrola přijme. Nová kontrola vzniká NOT VALID bez čtení tabulky a ověří ji další migrace ve vlastní transakci.
SET LOCAL lock_timeout = '5s';
ALTER TABLE deals.deals ADD CONSTRAINT deals_currency_format CHECK (currency ~ '^[A-Z]{3}$') NOT VALID;
ALTER TABLE deals.deals DROP CONSTRAINT deals_currency_check;
