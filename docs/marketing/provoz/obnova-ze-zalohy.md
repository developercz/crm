# Obnova Marketingu ze zálohy

Postup podle ADR-225 bod 5, ADR-227 bod 3 a ADR-243. Odhlášení a výmazy novější než bod obnovy se musí uplatnit dřív, než odejde jakákoli zpráva.

1. Zastavte proces worker (`kubectl scale deploy/marketing-worker --replicas=0`).
2. Obnovte databázi k bodu obnovy (PITR).
3. Spusťte jednorázový Job z image Marketingu s tajemstvím nástroje obnovy (klíče deníků jen pro čtení pod `marketing/consent-journal-reader` a `marketing/erasure-journal-reader`, databáze jako aplikace):
   `node dist/restore-cli.js block --restore-point <ISO čas bodu obnovy>`
   Odesílání všech tenantů je teď blokované i po spuštění workeru.
4. Spusťte worker a ostatní procesy. Formuláře a odhlášení fungují, zprávy čekají.
5. `node dist/restore-cli.js replay --since <ISO čas bodu obnovy>`
   Nástroj nejdřív přehraje deník výmazů (výmaz odběratelů a potlačení otiskem, výmazy z CRM s `origin: crm` i schválené žádosti v Marketingu s `origin: marketing`, které obnovenou čekající žádost uzavřou jako dokončenou, ADR-271), pak odvolání, odhlášení a námitky z deníku souhlasů a nakonec odesílání zapne. Výstup je JSON s počty podle výsledku. Neplatná položka běh zastaví a odesílání zůstane blokované.
6. Opakovaný běh je bezpečný, přehrané položky se přeskočí.
7. Úklid technických front (`platform.retention`) vrácené hotové položky a zprávy po lhůtě smaže znovu při nejbližším běhu. Souhrn výsledků kampaní se obnoví ke stejnému okamžiku jako zprávy, přehled kampaní proto zůstane konzistentní. Nic se nemaže ručně (ADR-328, `uchovani-front.md`).

Udělení souhlasu se z deníku nepřehrává. Deník může nést udělení z transakce, která se nakonec nepotvrdila, a udělení bez potvrzené transakce by bylo bez důkazu (ADR-243).

Obnova CRM: CRM znovu aplikuje svůj deník výmazů. Marketing už vymazal, opakované události zahodí podle stavu žádosti.
