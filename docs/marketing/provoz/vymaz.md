# Výmaz odběratele v Marketingu

Postup podle ADR-225, ADR-244 a ADR-269 až ADR-271.

## Kde se o výmaz žádá

| Odběratel | Místo žádosti | Co udělá Marketing |
|---|---|---|
| Propojený s kontaktem nebo leadem CRM | jen CRM (žádost o výmaz na záznamu) | zámek při `privacy.erasure_lock_acquired`, výmaz po `privacy.erasure_completed`, potvrzení do CRM (ADR-244) |
| Bez vazby na CRM (přihlášený formulářem) | Marketing, detail odběratele, Požádat o výmaz | žádost, zámek, schválení jiným uživatelem, výmaz (ADR-269) |

Žádost o propojeného odběratele Marketing odmítne s 409 a web ukáže odkaz na záznam v CRM podle `crmWebUrl` z `config.json` overlay. Zamčený výmazem z CRM odběratel jde vymazat jen dokončením žádosti v CRM.

## Průběh žádosti v Marketingu

1. Držitel `mk:privacy:request` podá žádost s kódem důvodu. Odběratel se hned zamkne, nic se mu neodešle a formulář s jeho adresou dává stejnou odpověď jako jindy. Lhůta `due_at` je podání plus politika `erasure_request_due_days` (výchozí 30 dní).
2. Jiný držitel `mk:privacy:approve` žádost schválí, nebo zamítne s kódem důvodu. Žadatel sám nerozhodne (403 s auditem `permission.denied` u žádosti). Proto provoz potřebuje aspoň dva uživatele s rolí admin.
3. Schválení v jedné transakci smaže adresu, jméno, stav souhlasu, žádosti double opt-in a atributy, vloží otisk adresy do potlačovacího seznamu s důvodem erasure a zapíše položku deníku výmazů s `origin: marketing`. Důkazy souhlasu bez adresy zůstávají do stanoviska právníka P6, otisk v potlačovacím seznamu podle P7.
4. Žadatel nebo schvalovatel může čekající žádost stáhnout. Stažení a zamítnutí zámek uvolní.

Selhání zápisu do deníku výmazů vrátí 503 a nic se nevymaže, žádost čeká dál. Alert MarketingJournalWriteFailing ukáže příčinu.

Odběratel, který se během čekající žádosti propojil s CRM (vznikl kontakt se stejnou adresou), schválení nedovolí. Žádost stáhněte a výmaz podejte v CRM.

## Runbooky alertů

### MarketingErasureRequestOverdue

**Příčina.** Žádost o výmaz odběratele bez vazby na CRM čeká po lhůtě `erasure_request_due_days` na schválení nebo zamítnutí. Žádost sama nevyprší ani se nerozhodne (ADR-270).

**Diagnostika.** Metrika `marketing_erasure_requests_overdue` počítá čekající žádosti po lhůtě přes tenanty. Odběratel je po celou dobu zamčený, nic se mu neposílá.

**Postup.**

1. Na obrazovce Žádosti o výmaz najděte žádosti označené Po lhůtě.
2. Rozhodněte je jiným uživatelem s rolí admin, než je žadatel. Pokud druhý admin není, je to provozní problém přiřazení rolí v Terraformu realmu marketing (ADR-90).
3. Zákonná lhůta vyřízení žádosti subjektu je věc správce, politiku `erasure_request_due_days` nastavte podle stanoviska právníka.

## Obnova ze zálohy

Výmazy z Marketingu se přehrají s ostatními výmazy (`obnova-ze-zalohy.md`). Žádost, kterou obnova vrátila do stavu čekání, přehrání uzavře jako dokončenou s rozhodnutím `journal_replay`.
