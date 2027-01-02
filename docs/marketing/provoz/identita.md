# Identita Marketingu

Podle ADR-223 a ADR-242. Vše v prostředích spravuje Terraform realmu s revizí druhou osobou (ADR-90). Lokální podoba je v `tools/local/keycloak/marketing-realm.template.json` a `tools/local/keycloak/crm-realm-marketing-clients.template.json`.

## Realm marketing

- Přístupový token 300 s (`accessTokenLifespan`), Marketing delší token nebo token bez iat odmítne s 401.
- Role: `admin`, `marketer`, `analyst`, `crm_integration`. Oprávnění k rolím jsou v `x-permission-catalog` kontraktu Marketingu.
- Veřejný klient `marketing-web`: authorization code s PKCE S256, přesměrování na `https://<marketing host>/auth/callback`, mapovač audience `marketing-api`.
- Důvěrný klient `crm`: jen client credentials, účet služby s rolí `crm_integration`, audience `marketing-api`, token 300 s. CRM jím čte `GET /v1/subscribers/by-crm-ref/{type}/{id}/consents` podle `docs/integrace/marketing-souhlas.md` (konektor marketing v CRM, ADR-237).
- Zprostředkování identity `crm` (typ keycloak-oidc) z realmu CRM s PKCE. Nese jen identitu, role CRM se nepřebírají. Propojenému uživateli přiřadí roli v Marketingu Terraform.
- Tenant: řádek `tenants.identities` s vydavatelem realmu (`https://auth.<doména>/realms/marketing`) a prázdnou organizací. Zapíše ho provoz po první migraci:
  `INSERT INTO tenants.identities (tenant_id, issuer) VALUES ('7e000000-0000-4000-8000-000000000001', '<issuer>')` pod vlastníkem schémat.

## Realm CRM

- Důvěrný klient `marketing-broker` pro zprostředkování identity, standardní tok s PKCE, přesměrování `https://auth.<doména>/realms/marketing/broker/crm/endpoint`, bez plného rozsahu rolí.
- Důvěrný klient `marketing` jen s client credentials, audience `crm-api`, token 300 s (ADR-214). V registru integračních klientů CRM (Nastavení, Integrace) s oprávněními ke čtení kontaktů a leadů (stačí i na katalog polí pro mapování, ADR-265), odběru webhooků, `crm:privacy:participate` a pro kroky řad `crm:activities:read`, `crm:activities:write`, `crm:tasks:write` a `crm:users:read` (ADR-306), pro skórování `crm:deals:read` a vlastníka zápisu polí skóre a stavu předání (ADR-313, ADR-314), s příznakem účastníka výmazu `erasure_participant` (ADR-232) a s rozsahem dat podle rozhodnutí vlastníka. Odběr událostí kontaktů, leadů, `activity.created`, `deal.created`, `deal.stage_changed` a `privacy.erasure_lock_acquired`, `privacy.erasure_lock_released` a `privacy.erasure_completed`. Tajemství klienta jde do `marketing/crm` (`connections`).
- Odběr webhooků Marketingu na `https://inbound.marketing.<doména>/v1/inbound/crm/<tenant>/webhooks`, doména v politice CRM `webhook_allowed_domains`. Tajemství odběru (`whsec_`) z odpovědi na založení jde do `marketing/crm` (`webhook_secrets`).

## Tajemství pod marketing/

| Klíč | Obsah |
|---|---|
| marketing/api | `database_url` aplikační role |
| marketing/migrate | `database_url` vlastníka schémat |
| marketing/tenant-keys | `json` s `link_keys` a `email_hash_key` po tenantech (ADR-241) |
| marketing/crm | `connections`: tenant, adresa CRM, token URL, klient, tajemství, tajemství webhooků |
| marketing/provider | `webhook_secrets` poskytovatele po tenantech |
| marketing/valkey | `url`, `ca` |
| marketing/consent-journal-writer, marketing/erasure-journal-writer | klíče zapisovačů deníků bez mazání |
| marketing/consent-journal-reader, marketing/erasure-journal-reader | klíče čtenářů pro nástroj obnovy |

## Runbooky alertů

### MarketingAccessTokenLifetimeRejected

**Příčina.** Realm marketing vydává přístupové tokeny delší než 5 minut nebo bez `iat`. Marketing je odmítá s 401, uživatelé se nepřihlásí (ADR-242, stejné pravidlo jako ADR-152 a ADR-156 v CRM).

**Diagnostika.** `marketing_access_token_rejected_total` roste. V realmu marketing `accessTokenLifespan` a nastavení klienta, které ho přepisuje (`access.token.lifespan` v atributech klienta).

**Postup.** Opravit nastavení realmu nebo klienta v Terraformu s revizí druhou osobou na 300 s. Ruční změna v konzoli Keycloaku se příštím během Terraformu přepíše. Tokeny vydané po opravě projdou hned.

