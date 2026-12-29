# Výmaz osobních údajů pro integrace

Integrace, která drží kopii kontaktů nebo leadů (například aplikace Marketing), musí výmaz z CRM propsat do své kopie a potvrdit ho (ADR-225, ADR-232, ADR-233). Výmaz se žádá vždy v CRM.

## Předpoklady

- Správce integrací zapne u klienta příznak **účastník výmazu** (`erasure_participant`) a přidělí oprávnění `crm:privacy:participate`. Příznak bez oprávnění CRM odmítne.
- Účastníkem žádosti je klient, který měl příznak v okamžiku podání žádosti. Klient přidaný později starší žádosti nevidí.

## Události

Odebírejte `privacy.erasure_lock_acquired`, `privacy.erasure_lock_released` a `privacy.erasure_completed`. Doručení má `record_type: erasure_notice` a `record_id` je id žádosti o výmaz. **Doručí se bez ohledu na rozsah dat klienta**, protože vaše kopie může obsahovat záznam, který už nevidíte (jiný vlastník, užší rozsah, sloučení).

```
{"id":"…","type":"privacy.erasure_lock_acquired","version":1,"timestamp":"…",
 "data":{"event_id":"…","record_type":"erasure_notice","record_id":"<id žádosti>","record_version":1}}
```

## Oznámení výmazu

```
GET /v1/erasure-notices/{id}
```

```
{ "id": "<id žádosti>", "status": "locked", "release_cause": null,
  "records": [ { "record_type": "contact", "record_id": "…" }, { "record_type": "lead", "record_id": "…" } ],
  "locked_at": "…", "released_at": null, "completed_at": null,
  "confirmation": { "status": "pending", "due_at": null, "confirmed_at": null, "counts": {} },
  "updated_at": "…" }
```

- `records` jsou všechny zahrnuté kontakty a leady (sloučené záznamy, lead z konverze, vybrané propojené). Nesou jen id. Shodu e-mailové adresy hledejte ve své kopii podle těchto id, záznam mimo váš rozsah dat v CRM nedočtete.
- `locked`: záznamy jsou zamčené. Okamžitě zastavte zpracování (odesílání, kroky řad, předání do CRM).
- `released` s `release_cause` `rejected` nebo `withdrawn`: žádost skončila bez výmazu, zámek zrušte. Potvrzení není potřeba (`not_required`).
- `completed`: výmaz v CRM je hotový. Vymažte nebo anonymizujte svou kopii a výmaz potvrďte do `confirmation.due_at`.

Pořadí doručení není zaručené, rozhoduje vždy stav oznámení z API. CRM doručení události počká, dokud stav oznámení odpovídá události.

## Potvrzení

```
POST /v1/erasure-notices/{id}/confirmation
Idempotency-Key: <uuid>

{ "counts": { "subscribers": 1, "email_events": 12 } }
```

- Jen u oznámení `completed` a jen jednou, jinak 409. Klíč idempotence chrání opakování.
- `counts` nese jen počty podle druhu, klíč je identifikátor (`^[a-z][a-z0-9_]{0,39}$`), nejvýš 20 druhů. Žádný text ani osobní údaj.
- Lhůta je doba dokončení plus politika `erasure_participant_due_hours` (výchozí 72 hodin). Chybějící potvrzení po lhůtě vidí správce v žádosti o výmaz, admini CRM dostanou upozornění v aplikaci a provoz alert. Výmaz v CRM na potvrzení nečeká.
- Stav `waived`: potvrzení prominul správce CRM, protože klient byl vyřazený (pozastavený v registru). Klient, který byl znovu aktivován, smí výmaz přesto potvrdit a stav bude `confirmed`. `confirmation_status=due` prominutá oznámení nevrací, `confirmation_status=waived` ano (ADR-250).

## Dohledání po výpadku

Když váš příjemce nepřijímal déle, než CRM opakuje doručení, projděte oznámení změněná od posledního zpracování:

```
GET /v1/erasure-notices?updated_since=<začátek posledního běhu minus 15 min>&limit=200
GET /v1/erasure-notices?confirmation_status=due
```

Seznam je řazený podle `updated_at` a id vzestupně a vrací jen oznámení žádostí, jejichž jste účastníkem.
