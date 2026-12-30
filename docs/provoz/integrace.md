# Integrační klienti a odchozí webhooky

Provozní postup pro veřejné API a odchozí webhooky (ADR-214 až ADR-219). Průvodce pro integrátory je v `docs/integrace`.

## 1. Integrační klient v Keycloaku přes Terraform

Klient se zakládá jen přes Terraform v repozitáři realmu s povinnou revizí druhou osobou (ADR-90). CRM klienta za běhu nezakládá a jeho tajemství nikdy nevidí. Klient má mít:

- typ důvěrný (client authentication zapnuté), jen grant client credentials a účet služby (`service_accounts_enabled = true`), standardní tok, implicitní tok, přímé přihlášení heslem a zařízení vypnuté,
- mapovač audience s hodnotou `OIDC_AUDIENCE` CRM, aby token prošel kontrolou publika,
- mapovač nároku `client_id` (v Keycloaku 25 a novějším ho dává výchozí scope účtu služby), podle něj CRM pozná token účtu služby,
- přístupový token nejvýš 300 s (`access_token_lifespan = "5m"`, ADR-152). Delší token CRM odmítne s 401 (ADR-156),
- žádné realm role. Role v tokenu klienta CRM ignoruje, oprávnění určuje registr v CRM.

Příklad pro poskytovatele `keycloak/keycloak`:

```hcl
resource "keycloak_openid_client" "integrace_zapier" {
  realm_id                     = keycloak_realm.crm.id
  client_id                    = "zapier-marketing"
  name                         = "Zapier, marketing"
  access_type                  = "CONFIDENTIAL"
  service_accounts_enabled     = true
  standard_flow_enabled        = false
  implicit_flow_enabled        = false
  direct_access_grants_enabled = false
  access_token_lifespan        = "300"
}

resource "keycloak_openid_audience_protocol_mapper" "integrace_zapier_audience" {
  realm_id                 = keycloak_realm.crm.id
  client_id                = keycloak_openid_client.integrace_zapier.id
  name                     = "audience-crm"
  included_custom_audience = "crm-api"
  add_to_access_token      = true
}
```

Tajemství klienta předá správce realmu integrátorovi bezpečným kanálem mimo CRM. Rotace tajemství je v Keycloaku (Regenerate secret nebo `keycloak_openid_client` s novým tajemstvím ve správci klíčů), CRM se nemění. Po znovuzaložení klienta se stejným `client_id` má účet služby nový `sub` a CRM ho odmítne s 401 (`auth.client_rejected`, důvod `subject_mismatch`). Správce integrací pak klienta v CRM zaregistruje znovu pod novým záznamem a starý pozastaví.

## 2. Registrace v CRM

Nastavení, Integrace, Registrace integračního klienta (oprávnění `crm:integrations:manage`, citlivé, výchozí jen role admin). Identifikátor je `client_id` z Keycloaku. Oprávnění jsou jen necitlivá oprávnění operací pro integrace, rozsah dat se počítá vůči vlastníkovi klienta. Pozastavení platí od dalšího požadavku. Registr zapíše, kdo a kdy klienta pozastavil (detail klienta, Pozastavil), a ten pak nesmí prominout chybějící potvrzení výmazu tohoto klienta (ADR-257). Klient neaktivního vlastníka je zastavený, dokud správce neurčí nového vlastníka.

Účastník výmazu (ADR-232, ADR-233): u aplikace, která drží kopii kontaktů nebo leadů (Marketing), zapne správce integrací příznak Účastník výmazu osobních údajů spolu s oprávněním `crm:privacy:participate`. To je oprávnění jen pro integrační klienty (`x-client-only` v katalogu), roli ho přiřadit nejde a role admin ho nemá (ADR-252). Klient pak dostává události výmazu bez ohledu na rozsah dat a potvrzuje výmaz, chybějící potvrzení hlídá alert `CrmErasureParticipantOverdue` (`docs/provoz/zadosti-o-vymaz.md`). Pole spravovaná integrací (skóre, stav předání) založí držitel `crm:settings:fields` v Nastavení, Vlastní pole, s volbou Zapisuje (ADR-235).

Nouzové zastavení všech klientů je kill switch modulu `integrations` (Nastavení, Moduly a funkce). Modul `webhooks` na něm závisí a vypíná se napřed.

## 3. Klíč šifrování tajemství odběrů

Tajemství odběrů webhooků je v databázi šifrované AES-256-GCM klíčem ze správce klíčů (ADR-30, ADR-218). Pod klíčem `crm/webhooks` je vlastnost `keys` ve tvaru `id:base64` s 32 bajty klíče, například vytvořeným `openssl rand -base64 32`. Prostředí ho zapne komponentou `deploy/components/webhooks`, která přidá ExternalSecret `crm-api-webhooks` s proměnnou `WEBHOOK_SECRET_KEYS` a NetworkPolicy pro odchozí HTTPS. Bez klíče API odběr nezaloží (503 connector-unavailable) a doručení skončí kódem chyby.

Rotace klíče:

1. Do `keys` přidat nový klíč na začátek, například `k2:<nový>,k1:<starý>`. První klíč šifruje, ostatní jen dešifrují.
2. Po obnovení ExternalSecret a restartu podů úloha `webhooks.reencrypt` každou hodinu přešifruje až 200 odběrů novým klíčem.
3. Až `SELECT count(*) FROM webhooks.subscriptions WHERE secret_key_id <> 'k2' OR previous_secret_key_id <> 'k2'` vrátí nulu, starý klíč z `keys` odebrat.

Tajemství odběru rotuje klient nebo správce v aplikaci (Vyměnit tajemství). Předchozí tajemství platí `webhook_rotation_overlap_hours` a doručení do té doby nese dva podpisy.

## 4. Egress

Příjemci jsou na veřejném internetu a NetworkPolicy cíl podle jména povolit neumí. Komponenta `deploy/components/webhooks` povolí podům `crm-api` port 443 na všechny adresy kromě privátních, loopback, link-local s metadaty cloudu a sdílených rozsahů. Povolené domény určuje politika `webhook_allowed_domains`, transport ověří, že se doména přeloží jen na veřejné adresy, a připojí se jen na ověřenou adresu. Až bude v clusteru allowlist podle FQDN (otevřený bod provozu), nahradí pravidlo seznam domén z politiky. Sandbox komponentu nepoužívá (ADR-213).

## 5. Alerty a metriky

| Alert | Výraz | Postup |
|---|---|---|
| `CrmWebhookDeadLetter` (warning) | `max by (namespace) (crm_webhook_deliveries_dead) > 0` po 15 minutách | Zjistit příčinu u příjemce (historie doručení odběru, kód odpovědi a kód chyby), po opravě přehrát podle kapitoly 6. Doručení, které už nemá smysl, uzavřít. |
| `CrmWebhookSubscriptionSuspended` (warning) | `max by (namespace) (crm_webhook_subscriptions_suspended) > 0` po 5 minutách | Odběr se pozastavil po trvalém selhávání nebo po odpovědi 410. Vlastník klienta a správci integrací mají upozornění. Po opravě příjemce odběr obnovit (Obnovit odběr), čekající doručení odejdou. Archivovat, pokud příjemce odběr zrušil. |

Další metriky: `crm_webhook_attempts_total{result}` (succeeded nebo kód chyby), `crm_webhook_deliveries_pending`, `crm_integration_requests_total`, `crm_integration_rejected_total{reason}` (unknown_client, subject_mismatch, client_suspended, client_owner_inactive, operation_not_integration) a denní spotřeba odchozích volání `crm_outbound_daily_usage{system="webhook"}`.

## 6. Dead letter webhooků přes replay-cli

Stejný Job a operátor jako u dead letter inboxu (`docs/provoz/dead-letter-replay.md`, ADR-158), operátor musí mít `crm:settings:admin`.

```
replay-cli webhook-list [--subscription <id odběru>]
replay-cli webhook-replay --delivery <id doručení> ... --actor <id uživatele CRM> --reason <INC-123>
replay-cli webhook-replay --subscription <id odběru> --all --actor <id> --reason <INC-123>
replay-cli webhook-close (--delivery <id> ... | --subscription <id> --all) --actor <id> --reason <INC-123>
```

Přehrání vrátí doručení do čekajících s novým počtem pokusů, uzavření ho přesune do closed a nepočítá se do alertu. Doručení archivovaného odběru přehrát nejde (rejected). Každá položka se audituje jako `webhooks.dead_letter_replayed` nebo `webhooks.dead_letter_closed` s důvodem. Jedno doručení jde zopakovat i v aplikaci (Doručit znovu).

## 7. Audit

Audit nese akce `integration.client_created`, `integration.client_updated`, `integration.client_suspended`, `integration.client_activated`, `auth.client_rejected`, `webhooks.subscription_created`, `webhooks.subscription_updated`, `webhooks.subscription_archived`, `webhooks.subscription_suspended`, `webhooks.secret_rotated`, `webhooks.ping_requested`, `webhooks.delivery_retried`, `webhooks.dead_letter_replayed` a `webhooks.dead_letter_closed`. Změny dat provedené klientem mají aktéra typu client s id klienta z registru. Potvrzení výmazu účastníkem má akci `integration.erasure_confirmed` s aktérem client.

## 8. Konektor marketing pro stav souhlasu

Detail kontaktu a leadu ukazuje stav souhlasů z aplikace Marketing (ADR-237). Zapnutí v prostředí:

1. V realmu `marketing` Terraform založí důvěrný klient `crm` jen s client credentials a oprávněním číst stav souhlasu (kontrakt Marketingu), s revizí druhou osobou (ADR-223).
2. Tajemství klienta uložit do správce klíčů pod `crm/marketing`, vlastnost `client_secret`.
3. Overlay přidá komponentu `deploy/components/marketing` a do ConfigMapy `crm-api` adresy `MARKETING_API_URL` (končí lomítkem), `MARKETING_TOKEN_URL` a `MARKETING_CLIENT_ID`. Komponenta zapne `MARKETING_ENABLED`, přidá ExternalSecret a NetworkPolicy na namespace `marketing` port 443. Běží-li Marketing mimo cluster, je potřeba egress podle FQDN (otevřený bod provozu).
4. Bez komponenty nebo při výpadku Marketingu vrací operace stavu souhlasu 503 a detail ukáže, že stav není dostupný. Do SLO se to nepočítá (ADR-164). Nouzové vypnutí je kill switch modulu `marketing`.

Kontrakt odpovědi, kterou CRM od Marketingu čte, je v `docs/integrace/marketing-souhlas.md`.
