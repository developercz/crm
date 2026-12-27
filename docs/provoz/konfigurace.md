# Přenos konfigurace mezi prostředími

Provozní postup pro balíček konfigurace (ADR-211, ADR-212). Konfigurace se připraví a ověří ve staging a do produkce se přenese
balíčkem s náhledem rozdílů. Mezi prostředími není žádná síťová cesta, balíček přenáší člověk.

## Co balíček nese a co nikdy

- Nese: oprávnění rolí, funkční flagy, politiky, pracovní kalendáře, důvody v číselnících, vlastní pole, pipeline s fázemi,
  definice podprocesů, pravidla slev, validační pravidla, rozložení stránek, přenos polí při konverzi, firemní reporty
  a nástěnky. Překlady konfigurovaných názvů jsou součástí položek.
- Nikdy: data záznamů, osobní údaje, tajemství, uživatelé a jejich role (Terraform, ADR-90), kill switch modulů (provozní zásah
  prostředí), kurzy, audit, soukromé a týmové reporty a pohledy, překlady textů UI.
- Položka s odkazem na data zdrojového prostředí (uživatel, tým, záznam, subjekt) se nepřenese a je v seznamu vynechaných
  s důvodem environment_reference. Typicky pipeline týmu, řešitel uživatelem v definici, firemní report s filtrem na vlastníka.
  V cíli ji nastavte ručně.
- Formát popisuje `docs/config/config-package.v1.schema.json`. Image ho kopíruje do `/app/contract/config-package.v1.schema.json`
  (`CONFIG_PACKAGE_SCHEMA_PATH`). Název prostředí v balíčku nastavuje proměnná `CRM_ENVIRONMENT` v overlay (dev, staging, prod).

## Postup

1. Ve staging: Nastavení, Konfigurace, Stáhnout balíček konfigurace (oprávnění `crm:settings:config_export`). Zkontrolujte
   zprávu o vynechaných položkách.
2. Volitelně uložte balíček do repozitáře jako `config/<prostředí>/<datum>.json` a otevřete PR. CI ověří schéma, otisky a verzi
   kontraktu, revize druhou osobou ukáže rozdíl položek.
3. V produkci: Nastavení, Konfigurace, Vybrat soubor balíčku (oprávnění `crm:settings:config_import`). Nahrání nic nezmění,
   jen uloží náhled.
4. Projděte náhled. Konflikt Změněno v tomto prostředí od posledního importu znamená, že někdo položku v produkci změnil ručně
   nebo ji produkce má jinak a nikdy ji neimportovala (typicky první přenos). Přepište jen položky, u kterých je produkce
   opravdu má mít jako staging. Nepovolená změna a Neprošlo kontrolou použití zastaví, opravte je ve zdroji a exportujte znovu.
5. Vyplňte důvod a použijte balíček. Celý balíček se zapíše v jedné transakci. Změna citlivých oprávnění rolí, nebo každá změna
   s politikou `config_import_approval` always, čeká na schválení jiným správcem s `crm:settings:admin`. Neschválený import
   vyprší po 7 dnech.
6. Pokud mezitím někdo změnil konfiguraci, aplikace i schválení vrátí, že se konfigurace od náhledu změnila. Nahrajte balíček
   znovu, nebo v detailu importu stáhněte původní balíček a nahrajte ho pro nový náhled.

## Pravidla aplikace

- Položky se nemažou. Archivovatelné druhy (vlastní pole, pravidla, rozložení, číselníky, kalendáře, pravidla slev, reporty,
  nástěnky) se archivují, ostatní (pipeline, definice, politiky, role, flagy, mapování) zůstávají beze změny. Fáze pipeline
  mimo balíček se archivuje. Archivovaný report ani nástěnku import neobnoví.
- Každá položka se zapíše operací, kterou by šla změnit ručně, s jejími oprávněními, validací, auditem a událostmi. Kdo nemá
  oprávnění k danému druhu, uvidí položku jako konflikt Chybí oprávnění.
- Změna nepůsobí zpětně: běžící podprocesy dobíhají podle verze definice a snapshotu politik, uložené hodnoty vlastních polí
  zůstávají.
- Stejný balíček podruhé nic nezmění. Otisky po posledním importu jsou v `config.item_state` a zůstávají i po úklidu historie.

## Audit a historie

- Audit bez hodnot: `config.exported`, `config.import_previewed`, `config.import_requested`, `config.import_applied`,
  `config.import_approved`, `config.import_rejected`, `config.import_withdrawn`, `config.import_expired` (typ záznamu
  `config_import`). Změněné položky mají navíc audit své operace s důvodem `config-import:<id>`.
- Historie importů s balíčkem a náhledem je v `config.imports`, uchování řídí politika `config_import_retention_days`
  (výchozí 365 dnů), úklid běží úlohou `config.import_retention` každou hodinu.

## Bezpečnost

- Stažený balíček popisuje oprávnění rolí, politiky a prahy slev. Ukládejte ho do repozitáře s revizí nebo zabezpečeného
  úložiště, neposílejte e-mailem. Práh marže pravidla slev exportuje a v náhledu vidí jen držitel `crm:products:cost`.
- Ručně upravený balíček API odmítne podle otisků. Úprava se dělá ve zdrojovém prostředí a exportem.
- Modul `config` jde vypnout kill switchem `module.config`, například pokud by se import zneužíval.
