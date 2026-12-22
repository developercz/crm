# Implementační zadání po revizi z 10. 12. 2026

Zadání vycházejí z commitu 555eef2 a z ADR-135 až ADR-144. Popisují změny slovně po souborech, testy, kritéria přijetí a odhady. Kód neobsahují, slouží jako podklad pro implementaci v Claude Code. Údaje o externích API označené OVĚŘIT a předpoklady označené POTVRDIT je nutné před implementací ověřit.

| Soubor | Úkoly | Odhad MD | Vlastník |
|---|---|---|---|
| `zadani-udalosti-a-soukromi.md` | B1 dead letter a replay, B6 technická úložiště bez osobních údajů, B10 katalog událostí, B12 deník výmazů | 12,5 až 18 | Dev A |
| `zadani-opravneni-a-flagy.md` | B2 zneplatnění cache, B3 feature flagy a kill switch, B4 stav uživatele, B7 audit 403 | 14,5 až 22,5 | Dev A, UI Dev C |
| `zadani-hranice-modulu-a-vymaz.md` | B5 porty a test importů, B9 audit jako fáze výmazu, B11 integrita pnpm a sken | 9 až 15 | Dev A |
| `zadani-data.md` | B14 partitioning aktivit, B8 indexy a řazení, B13 oprava CLAUDE.md | 8 až 11,5 | Dev A, vlastník |
| `zadani-integrace-a-import.md` | C1 host inbound, C6 import a HubSpot, C7 Salesforce, C8 DocuSign demo | 28 až 47 | Dev B, část Dev A |
| `zadani-kvoty.md` | A5 kvóty: K1 příchozí kvóty, Redis (Valkey), 429 a politiky, K2 brána odchozích volání s pooly realtime a bulk a denní čítače. Návrh k rozhodnutí vlastníka (D-K1 až D-K13) s návrhem ADR | 9 až 14, Dev C 0,5 až 1 | Dev A, UI Dev C |

Opravy jádra dohromady 44 až 67 MD, většinou Dev A. Integrace a import 28 až 47 MD pro Dev B a obrazovky importu 4 až 6 MD pro Dev C. Konektory M365, DocuSign a ERP (C2 až C4) mají vlastní odhady v plánu do pilotu.

## Doporučené pořadí slučování

1. B13, B8, B7, B10 a C1, které na ničem nezávisí.
2. B5 porty, protože na ně navazují B6, B9 a výmaz v B14.
3. B2, pak B3 a B4, protože flagy a stav uživatele používají zneplatnění cache.
4. B14 před prvním nasazením do produkce.
5. B1, B6 ve dvou vydáních, B9, B11, B12.
6. C6 až C8 a C10 souběžně u Dev B a Dev C.

## Rozhodnutí vlastníka, která zadání potřebují

Vlastník 13. 12. 2026 přijal všechna doporučení. Zapsaná jsou v ADR-145 až ADR-152. D4, D5 a D11 zůstávají otevřené (D5 rozhodnuto 22. 12. 2026 v ADR-166), protože doporučení zní ověřit nebo rozhodnout a chybí k nim vstup. D12 čeká na stanovisko právníka.

| Id | Rozhodnutí | Zdroj | Doporučení | Stav |
|---|---|---|---|---|
| D1 | ADR-140: tři měsíce dopředu znamená aktuální měsíc a tři následující | zadani-data | ano | přijato, ADR-145 |
| D2 | Výchozí rozsah importu, období aktivit, úkoly a přílohy zdroje | zadani-integrace C6.2 | kmenová data, otevřené obchody, aktivity za 24 měsíců, přílohy vypnuté | přijato, ADR-146 |
| D3 | Import otevřených obchodů ve fázích s branou, nový ADR k ADR-72 | zadani-integrace R1 | povolit jen importu, s auditem a bez publikace stage_changed | přijato, ADR-147 |
| D4 | Egress allowlist podle FQDN, nový ADR k ADR-29 | zadani-integrace | rozhodnout podle síťového řešení clusteru | otevřené, chybí popis sítě clusteru |
| D5 | Skener zranitelností image a práh blokace, nový ADR | zadani-hranice B11 | rozhodnout | přijato 22. 12. 2026, Grype a práh Critical a High s opravou, ADR-166 |
| D6 | Deník výmazů v odděleném bucketu s oddělenými klíči, nový ADR nad ADR-133 | zadani-udalosti B12 | ano | přijato, ADR-148 |
| D7 | Audit každého 403, nový ADR | zadani-opravneni B7 | ano | přijato, ADR-149 |
| D8 | Kroky přidělené uživateli, který byl deaktivován, nad doslovný text ADR-138 | zadani-opravneni OB-5 | přeřadit eskalací podle ADR-76 | přijato, ADR-150 |
| D9 | Moduly org a i18n doplnit mezi nevypnutelné, protože bez nich nejde přihlášení do UI | zadani-opravneni OB-2 | ano, upřesnit ADR-137 | přijato, ADR-151 |
| D10 | Krátká platnost přístupového tokenu v Keycloaku, aby zakázaný uživatel ztratil přístup rychle | zadani-opravneni OB-6 | 5 minut | přijato, ADR-152 |
| D11 | Pravidla alertů v clusteru, zda Prometheus čte PrometheusRule | zadani-data, zadani-opravneni OB-11 | ověřit u provozu clusteru | otevřené, ověřit u provozu clusteru |
| D12 | Uchování původního id po výmazu a anonymizace názvu obchodu | zadani-integrace, zadani-udalosti | stanovisko právníka k ADR-59 | čeká na právníka |
