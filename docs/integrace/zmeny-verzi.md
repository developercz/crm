# Změny verzí a zastarávání

Verze kontraktu je v `info.version` souboru [crm-public-api.yaml](crm-public-api.yaml). Cesty API se mezi verzemi nemění (`/v1`).

## Bez upozornění

Tyto změny mohou přijít kdykoli, integrace s nimi musí počítat:

- nová operace, nový nepovinný parametr, nová nepovinná hlavička,
- nové pole v odpovědi a v doručení webhooku,
- nová hodnota výčtu v odpovědi (neznámou hodnotu zpracujte jako obecný případ),
- nový typ chyby se stejným stavovým kódem, nový typ odebíratelné události,
- změna textů `title`, `detail` a `message`.

## S ohlášením

Změna, která by existující integraci rozbila (odebrání operace, pole nebo hodnoty, nové povinné pole, změna významu), vychází jako nová operace nebo nová verze pole souběžně se starou. Stará operace se označí jako zastaralá:

```
Deprecation: @1830297600
Sunset: Wed, 01 Jul 2028 00:00:00 GMT
Link: <https://crm.example.cz/docs/integrace/zmeny-verzi.md>; rel="deprecation"
```

- `Deprecation` (RFC 9745) nese okamžik zastarání, `Sunset` (RFC 8594) datum odebrání, nejméně 6 měsíců po zastarání.
- Ohlášení jde vlastníkům integračních klientů a do changelogu tohoto průvodce.
- Typ události webhooku se mění novou verzí (`version`) doručovanou souběžně se starou, dokud odběry staré verze nezaniknou.

Dnes žádná operace zastaralá není.

## Changelog

- **1.56 (31. 12. 2026):** pole `personal` v `RecordField` odpovědi `GET /v1/record-fields/{entity}`: `true` u osobního údaje. U standardního pole podle katalogu kontraktu, u vlastního pole podle metadat pole. Integrace, které přenášejí data do jiného systému, se podle něj rozhodují, zda pole přenést (například mapování polí v Marketingu). Pole je v odpovědi vždy, aditivní změna, existující integrace se nemění.
- **1.55 (30. 12. 2026):** veřejná část beze změny, nová verze kvůli oddělení povinností u prominutí potvrzení výmazu v interní části (ADR-257). Pro integrace se nic nemění.
- **1.54 (29. 12. 2026):** stav potvrzení `waived` v oznámení výmazu a ve filtru `confirmation_status`: správce CRM potvrzení vyřazeného (pozastaveného) klienta prominul, potvrdit jde přesto ([Výmaz osobních údajů](vymaz.md)). Veřejná část kontraktu nese strojově čitelný katalog odebíratelných událostí `x-webhook-events` ([Webhooky](webhooky.md)). Oprávnění `crm:privacy:participate` je jen pro integrační klienty. Aditivní, existující integrace musí jen přijmout novou hodnotu výčtu stavu potvrzení.
- **1.53 (29. 12. 2026):** odebíratelné události výmazu a `activity.created`, oznámení výmazu a potvrzení výmazu v `/v1/erasure-notices` ([Výmaz osobních údajů](vymaz.md)), `updated_since` a řazení `updated_at` u kontaktů a leadů a `updated_at` v jejich odpovědi ([Synchronizace](synchronizace.md)), `GET /v1/activities/{id}` a směr aktivity `direction`, `preferred_locale` kontaktu a leadu, `owner_client_id` a `writable` u vlastních polí ([Pole spravovaná integrací](pole-spravovana-integraci.md)), `erasure_participant` v `GET /v1/integration-clients/me`. Vše aditivní, existující integrace se nemění.
- **1.52 (28. 12. 2026):** nová operace `GET /v1/reason-codes` pro čtení číselníků důvodů diskvalifikace leadu a prohry obchodu ([Číselníky důvodů](ciselniky-duvodu.md)).
- **1.51 (28. 12. 2026):** první verze API pro integrace a odchozích webhooků.
