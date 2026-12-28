# CRM API pro integrace

Průvodce pro vývojáře integrací (Make, Zapier, n8n, vlastní skripty). Integrace pracuje s CRM přes veřejné API pod vlastním účtem služby a o změnách záznamů se dozví odchozími webhooky.

- [Přihlášení](prihlaseni.md): klient OAuth 2.1 s grantem client credentials, token a co klient smí.
- [Kvóty](kvoty.md): limity požadavků, hlavičky RateLimit a odpověď 429.
- [Idempotence](idempotence.md): bezpečné opakování zápisů s hlavičkou Idempotency-Key.
- [Chyby](chyby.md): formát problem+json a nejčastější odpovědi.
- [Číselníky důvodů](ciselniky-duvodu.md): kódy důvodů pro diskvalifikaci leadu a prohru obchodu.
- [Webhooky](webhooky.md): odběry, obsah doručení, ověření podpisu, opakování a pozastavení.
- [Změny verzí a zastarávání](zmeny-verzi.md): co se smí změnit bez upozornění a jak se ohlašuje odebrání.

Kontrakt pro integrace je [crm-public-api.yaml](crm-public-api.yaml) (OpenAPI 3.1). Obsahuje jen operace, které integrace smí volat, a objekt webhooks s tvarem doručení. Soubor se generuje z kontraktu CRM a ručně se neupravuje.

## Rychlý začátek

```
TOKEN=$(curl -s https://auth.example.cz/realms/crm/protocol/openid-connect/token \
  -d grant_type=client_credentials -d client_id=zapier-marketing -d client_secret="$SECRET" | jq -r .access_token)
curl -s https://crm.example.cz/api/v1/integration-clients/me -H "Authorization: Bearer $TOKEN"
curl -s "https://crm.example.cz/api/v1/accounts?limit=50" -H "Authorization: Bearer $TOKEN"
```
