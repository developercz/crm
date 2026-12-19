# Obnova databáze ze zálohy

Postup pro obnovu Postgresu CRM z WAL archivu (PITR) nebo ze zálohy. Řídí se ADR-59 a ADR-133.

## Proč je to potřeba

Obnova k času před dokončeným výmazem osobních údajů vrátí anonymizovaná data i bez záznamu o žádosti. Proto se každý dokončený výmaz zapisuje do deníku `erasure-journal/` v úložišti příloh mimo databázi. Deník nese jen typy a id záznamů, žádné osobní údaje. Obnova databáze ho nevrátí ani nesmaže.

## Postup

1. Zastavit provoz: v ArgoCD vypnout automatickou synchronizaci a škálovat `crm-api` na 0 replik. Web může běžet, bez API nic nezapíše.
2. Obnovit databázi podle postupu CloudNativePG nebo poskytovatele na zvolený čas.
3. Spustit migrace, pokud obnovená databáze je ve starší verzi schématu: job `crm-api-migrate` ze stejného digestu image, jaký běží v prostředí. Job ověří značku prostředí databáze (`platform.database_environment`) proti proměnné `CRM_DB_ENVIRONMENT` z overlay a při neshodě skončí dřív, než cokoli změní (ADR-140). Obnova do prázdné instance značku nemá, první běh jobu ji zapíše z overlay, proto job spouštět jen z overlay cílového prostředí.
4. Znovu uplatnit výmazy: spustit `node dist/reapply-erasures-cli.js` v image API se stejným digestem a se stejným prostředím jako `crm-api` (ConfigMap `crm-api` a tajemství `crm-api`). Příkaz vypíše počet žádostí a anonymizovaných záznamů po modulech. Opakované spuštění je bezpečné.
5. Zkontrolovat v auditu záznamy `privacy.erasure_reapplied` pro každou žádost z deníku.
6. Vrátit `crm-api` na původní počet replik a zapnout automatickou synchronizaci.
7. Ověřit partition aktivit. Partition založené po čase obnovy obnova nevrátí, úloha `activities.partitions` je doplní při prvním běhu po startu API. Ukazatel `crm_activities_partitions_missing` má být nula (`docs/provoz/partition-aktivit.md`).

## Úložiště

- Prefix `erasure-journal/` nesmí mít pravidlo životního cyklu, které objekty maže.
- V produkci zapnout pro prefix verzování nebo Object Lock, aby deník nešlo přepsat ani smazat.
- Test obnovy se dělá čtvrtletně podle zásad zálohování a ověří i tento postup.
