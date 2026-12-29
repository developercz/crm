# Stav souhlasu z Marketingu v CRM

CRM ukazuje na detailu kontaktu a leadu stav souhlasů z aplikace Marketing jen pro čtení (ADR-224, ADR-237). Souhlasy vlastní Marketing, CRM si je neukládá a čte je při každém zobrazení konektorem `marketing`. Tato stránka popisuje kontrakt, který CRM od Marketingu očekává. Marketing ho implementuje ve svém kontraktu (`docs/marketing/api/`) a změna, která ho poruší, je změna CRM.

## Volání

```
GET {MARKETING_API_URL}v1/subscribers/by-crm-ref/{type}/{id}/consents
Authorization: Bearer <token klienta crm v realmu marketing>
Accept: application/json
```

- `type` je `contact` nebo `lead`, `id` je id záznamu v CRM.
- Token vydá realm `marketing` důvěrnému klientovi `crm` s grantem client credentials. CRM ho drží do vypršení a po 401 si vyžádá nový.
- Volání jde přes bránu odchozích volání (systém `marketing`, nejvýš čtyři souběžná volání), časový limit `MARKETING_TIMEOUT_MS` (výchozí 3 s). Marketing smí vrátit 429 nebo 503 s Retry-After.

## Odpověď 200

```
{
  "suppressed": false,
  "consents": [
    { "purpose": "newsletter", "purpose_type": "marketing", "label": "Novinky", "label_translations": { "en": "News" },
      "status": "granted", "changed_at": "2026-12-20T10:00:00Z" },
    { "purpose": "tracking", "purpose_type": "tracking", "label": "Měření", "status": "none", "changed_at": null }
  ]
}
```

| Pole | Typ | Význam |
|---|---|---|
| `suppressed` | boolean | Adresa je na potlačovacím seznamu tenanta, Marketing na ni nic neodešle |
| `consents[].purpose` | `^[a-z][a-z0-9_]{0,39}$` | Klíč účelu |
| `consents[].purpose_type` | `marketing` nebo `tracking` | Obchodní sdělení nebo měření |
| `consents[].label` | text 1 až 200 znaků | Popisek účelu ve výchozím jazyce tenanta |
| `consents[].label_translations` | objekt jazyk → text, nepovinné | Překlady popisku |
| `consents[].status` | `none`, `pending`, `granted`, `withdrawn`, `objected` | Stav podle ADR-227 |
| `consents[].changed_at` | date-time nebo null | Poslední změna stavu |

Nejvýš 50 účelů. Další vlastnosti odpověď smí nést, CRM je ignoruje. E-mailovou adresu ani důkaz souhlasu CRM nečte a nezobrazuje.

## Ostatní odpovědi

- `404`: Marketing záznam nezná, CRM ukáže, že souhlas neeviduje.
- `401`: CRM jednou obnoví token a zopakuje volání.
- Jiný stav, chyba spojení nebo odpověď mimo schéma výše: CRM vrátí `503 connector-unavailable` a detail ukáže, že stav souhlasu není dostupný.
