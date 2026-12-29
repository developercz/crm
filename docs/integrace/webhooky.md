# Webhooky

CRM posílá krátké podepsané oznámení o změně záznamu na adresu odběru. Data záznamu oznámení nenese, dočtěte je přes API s vlastním rozsahem dat.

## Odběr

```
POST /v1/webhook-subscriptions
Idempotency-Key: <uuid>

{ "url": "https://hooks.example.com/crm", "event_types": ["account.created", "deal.stage_changed"] }
```

- Klient potřebuje oprávnění `crm:webhooks:manage` a ke každému typu oprávnění ke čtení jeho záznamů. Seznam typů vrací `GET /v1/webhook-event-types`, strojově čitelný katalog s verzí, druhem záznamu a oprávněním nese i veřejná část kontraktu `crm-public-api.yaml` v rozšíření `x-webhook-events` pro kontraktové testy klientů (ADR-256).
- Adresa musí používat https na portu 443, doménu z povolených domén CRM (domluvte se správcem CRM), bez IP adresy, jména a hesla a části za `#`. Doména se nesmí přeložit na neveřejnou adresu.
- Odpověď nese `secret` jen jednou. Uložte ho bezpečně, znovu ho CRM nevydá. Nové tajemství vydá `POST /v1/webhook-subscriptions/{id}/secret-rotation`, předchozí pak ještě 24 hodin platí a doručení nese oba podpisy.
- `POST /v1/webhook-subscriptions/{id}/ping` pošle testovací událost `webhook.ping`.
- Stav odběru: `active`, `paused` (ručně), `suspended` (automaticky po trvalém selhávání nebo po odpovědi 410), `archived`. Obnovení je `PATCH` se `status: active`.

## Doručení

```
POST https://hooks.example.com/crm
Content-Type: application/json
webhook-id: 1f0c…
webhook-timestamp: 1798444800
webhook-signature: v1,K5oZ…=

{"id":"1f0c…","type":"account.created","version":1,"timestamp":"2026-12-28T10:00:00.000Z",
 "data":{"event_id":"7d4f…","record_type":"account","record_id":"a1b2…","record_version":1}}
```

- `webhook-id` je stejné při každém opakování téhož doručení. Podle něj zahoďte duplicitu, doručení je alespoň jednou.
- Pořadí doručení není zaručené. Rozhoduje `record_version` a aktuální stav záznamu z API.
- Doručí se jen události o záznamech, které klient v okamžiku doručení smí číst. Po zúžení oprávnění nebo rozsahu se další doručení přeskočí.
- `activity.created` má `record_type: activity`. Aktivitu dočtete `GET /v1/activities/{id}`, nese druh, směr `direction` (`inbound` od kontaktu, `outbound` od firmy, nebo `null`) a odkazy na firmu, kontakt, lead a obchod. Doručí se jen aktivity autorů v rozsahu dat klienta, stejně jako u seznamu aktivit.
- Události výmazu `privacy.erasure_lock_acquired`, `privacy.erasure_lock_released` a `privacy.erasure_completed` mají `record_type: erasure_notice` a id žádosti o výmaz. Odebírá je jen klient s příznakem účastníka výmazu a doručí se bez ohledu na rozsah dat, podrobnosti jsou v [Výmaz osobních údajů](vymaz.md).

## Ověření podpisu

Podpis je podle [Standard Webhooks](https://www.standardwebhooks.com): HMAC-SHA256 nad `webhook-id.webhook-timestamp.tělo` s klíčem z base64 části tajemství za `whsec_`. Hlavička může nést více podpisů oddělených mezerou, přijměte doručení, když sedí kterýkoli. Odmítněte časové razítko starší nebo novější než 5 minut a porovnávejte v konstantním čase. Hotové knihovny Standard Webhooks pro běžné jazyky podpis ověří samy.

```js
import { createHmac, timingSafeEqual } from 'node:crypto'
function verify(secret, headers, rawBody) {
  const ts = Number(headers['webhook-timestamp'])
  if (Math.abs(Date.now() / 1000 - ts) > 300) return false
  const key = Buffer.from(secret.split('_')[1], 'base64')
  const expected = createHmac('sha256', key).update(`${headers['webhook-id']}.${ts}.${rawBody}`).digest()
  return headers['webhook-signature'].split(' ').some((s) => {
    const given = Buffer.from(s.split(',')[1] ?? '', 'base64')
    return s.startsWith('v1,') && given.length === expected.length && timingSafeEqual(given, expected)
  })
}
```

## Odpověď a opakování

- Odpovězte 2xx do 10 sekund a zpracujte doručení až potom. Tělo odpovědi CRM nečte.
- Jiná odpověď nebo chyba spojení vede k opakování s exponenciálním odstupem (od 30 s až po 6 hodin, s náhodnou složkou), nejvýš 12 pokusů nebo 72 hodin. Retry-After v odpovědi 429 nebo 503 CRM respektuje.
- Přesměrování 3xx CRM nesleduje a počítá jako chybu.
- 410 Gone odběr hned pozastaví.
- Po vyčerpání pokusů skončí doručení v nedoručených. Správce ho může doručit znovu, klient přes `POST /v1/webhook-deliveries/{id}/retry`.
- Když doručení selhávají bez přestávky 24 hodin, odběr se pozastaví a vlastník klienta dostane upozornění.
- Historie doručení s kódy odpovědí a dobou je v `GET /v1/webhook-subscriptions/{id}/deliveries`.

Hodnoty odstupů, pokusů a lhůt jsou výchozí politiky CRM a správce je může změnit.
