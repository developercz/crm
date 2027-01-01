# CRM API pro integrace

Průvodce pro vývojáře integrací (Make, Zapier, n8n, vlastní skripty). Integrace pracuje s CRM přes veřejné API pod vlastním účtem služby a o změnách záznamů se dozví odchozími webhooky.

- [Přihlášení](prihlaseni.md): klient OAuth 2.1 s grantem client credentials, token a co klient smí.
- [Kvóty](kvoty.md): limity požadavků, hlavičky RateLimit a odpověď 429.
- [Idempotence](idempotence.md): bezpečné opakování zápisů s hlavičkou Idempotency-Key.
- [Chyby](chyby.md): formát problem+json a nejčastější odpovědi.
- [Číselníky důvodů](ciselniky-duvodu.md): kódy důvodů pro diskvalifikaci leadu a prohru obchodu.
- [Webhooky](webhooky.md): odběry, obsah doručení, ověření podpisu, opakování a pozastavení.
- [Synchronizace](synchronizace.md): rekonciliace kontaktů a leadů podle updated_since a aktivity se směrem.
- [Výmaz osobních údajů](vymaz.md): události výmazu pro účastníky, oznámení výmazu a potvrzení výmazu.
- [Pole spravovaná integrací](pole-spravovana-integraci.md): vlastní pole, která zapisuje jen vaše integrace, například skóre.
- [Stav souhlasu pro CRM](marketing-souhlas.md): co CRM čte z aplikace Marketing a v jakém tvaru.
- [Změny verzí a zastarávání](zmeny-verzi.md): co se smí změnit bez upozornění a jak se ohlašuje odebrání.

Aplikace Marketing (ADR-221 až ADR-231) je pro CRM obyčejná integrace a tento průvodce platí pro ni stejně. Typické nastavení klienta Marketingu: oprávnění `crm:contacts:read`, `crm:contacts:write`, `crm:leads:read`, `crm:leads:write`, `crm:activities:read`, `crm:activities:write`, `crm:tasks:write`, `crm:users:read`, `crm:deals:read`, `crm:webhooks:manage` a `crm:privacy:participate`, příznak účastníka výmazu, rozsah dat podle toho, které kontakty má Marketing vidět, a vlastník polí skóre a stavu předání.

Kontrakt pro integrace je [crm-public-api.yaml](crm-public-api.yaml) (OpenAPI 3.1). Obsahuje jen operace, které integrace smí volat, a objekt webhooks s tvarem doručení. Soubor se generuje z kontraktu CRM a ručně se neupravuje.

## Rychlý začátek

```
TOKEN=$(curl -s https://auth.example.cz/realms/crm/protocol/openid-connect/token \
  -d grant_type=client_credentials -d client_id=zapier-marketing -d client_secret="$SECRET" | jq -r .access_token)
curl -s https://crm.example.cz/api/v1/integration-clients/me -H "Authorization: Bearer $TOKEN"
curl -s "https://crm.example.cz/api/v1/accounts?limit=50" -H "Authorization: Bearer $TOKEN"
```
