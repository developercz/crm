# Přihlášení

Integrace je klient OAuth 2.1 v Keycloaku s grantem client credentials. Klienta založí správce realmu, správce CRM ho zaregistruje a určí oprávnění, rozsah dat a kvóty. Tajemství klienta dostanete od správce realmu, CRM ho nikdy nezná ani nezobrazí.

## Token

```
POST https://auth.example.cz/realms/crm/protocol/openid-connect/token
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials&client_id=<id klienta>&client_secret=<tajemství>
```

Token platí nejvýš 5 minut. Získejte nový před vypršením (`expires_in` v odpovědi), token s delší platností nebo bez `iat` CRM odmítne s 401. Token posílejte v hlavičce `Authorization: Bearer <token>`.

## Co klient smí

- Jen operace označené v kontraktu pro integrace. Ostatní operace vrací 403 s typem `integration-operation-forbidden`, i kdyby klient oprávnění měl. Seznam je v [crm-public-api.yaml](crm-public-api.yaml).
- Jen s oprávněními, která mu správce přiřadil. Role v tokenu se ignorují. `GET /v1/integration-clients/me` vrátí oprávnění, rozsah dat a kvótu klienta.
- Jen záznamy v rozsahu dat klienta. Rozsah se počítá vůči vlastníkovi klienta v CRM (jeho záznamy, jeho tým, nebo všechny). Záznam mimo rozsah vrací 404 stejně jako neexistující.
- Zápisy, které CRM provede za klienta, nesou v auditu a událostech aktéra typu client. Nový záznam potřebuje `owner_id` aktivního uživatele CRM, seznam uživatelů vrací `GET /v1/users`.

## Odmítnutí

| Odpověď | Význam |
|---|---|
| 401 unauthorized | Chybí token, je neplatný, prošlý, delší než 5 minut, nebo klient není v CRM registrovaný. Také token jiného účtu služby se stejným client_id (klient znovu založený v Keycloaku). |
| 403 integration-client-suspended | Správce klienta pozastavil nebo vlastník klienta už v CRM není aktivní. |
| 403 integration-operation-forbidden | Operace není pro integrace. |
| 403 forbidden | Klient nemá oprávnění operace. |
| 503 module-disabled | Veřejné API je dočasně vypnuté. Zkuste to později. |

Každé odmítnutí 401 klienta a 403 se zapisuje do auditu CRM bez těla požadavku.
