# Doručení přes Amazon SES

Provozní postup a runbook brány odesílání Marketingu (ADR-272 až ADR-280). Adaptér je `apps/marketing-api/src/modules/delivery/ses.ts`, dispečer a zpracování událostí `delivery/index.ts`, nahřívání `delivery/reputation.ts`, nasazení `deploy/marketing/components/ses`.

## Jak to funguje

- Moduly zařazují zprávy do fronty `delivery.outgoing` s klíčem deduplikace. Obsah ani adresa se neukládají, skládají se těsně před odesláním.
- Dispečer v procesu worker posílá nejdřív transakční zprávy (potvrzení odběru), pak hromadné. Před každou zprávou ověří blokaci po obnově, výmaz a zámek odběratele, souhlas s účelem a potlačovací seznam.
- Rychlost je limit účtu SES snížený politikou `delivery_max_send_rate_per_second`, hromadné zprávy nechají transakčním podíl `delivery_transactional_reserve_percent`. Kvóty drží Valkey, bez něj hromadné zprávy čekají.
- Hromadný proud má denní strop nahřívání `warmup_daily_limits` a podle míry odrazů a stížností se zpomalí nebo zastaví.
- Události SES přichází přes SNS na host inbound, ověří se podpis, téma a stáří, uloží se do inboxu a worker je zpracuje.

## Zřízení účtu (mimo tým)

1. Účet AWS pro Marketing, region **eu-central-1**. Smlouvu o zpracování a subzpracovatele posoudí právník (P8).
2. **Žádost o produkční přístup** (výstup ze sandboxu). V sandboxu jde posílat jen na ověřené adresy a s limitem 200 zpráv za 24 hodin a 1 zprávou za sekundu, adaptér limity čte z `GetAccount`.
3. **Identity domén** pro odesílací subdomény mimo firemní poštu, například `info.<doména>` (transakční) a `news.<doména>` (hromadné):
   - Easy DKIM 2048 bitů: tři záznamy CNAME `<token>._domainkey.<doména>` na `<token>.dkim.amazonses.com` podle konzole SES.
   - **Vlastní MAIL FROM**, například `bounce.news.<doména>`: MX `10 feedback-smtp.eu-central-1.amazonses.com` a TXT `v=spf1 include:amazonses.com ~all`. Tím je SPF zarovnané s doménou From. Chování při chybě MX nastavit na odmítnutí odeslání, ne na návrat k doméně amazonses.com.
   - DMARC na organizační doméně: `_dmarc.<doména>` TXT `v=DMARC1; p=none; rua=mailto:<adresa reportů>` a postup na `quarantine` a `reject` podle reportů (O8). Středník je tu součást syntaxe záznamu DMARC.
4. **Konfigurační sady** `mk-<tenant>-transactional` a `mk-<tenant>-bulk`, každá s cílem událostí do tématu SNS tenanta s typy **Send**, Delivery, Bounce, Complaint, Reject a DeliveryDelay. Událost Send je povinná, rozhoduje nejisté zprávy (ADR-276).
5. **Tenant SES** (funkce Tenants) pro tenanta Marketingu s přiřazenými identitami a konfiguračními sadami, jeho jméno jde do `ses_tenant`.
6. **Téma SNS** `mk-<tenant>-ses-events` v eu-central-1 a odběr HTTPS na `https://<host inbound>/v1/inbound/provider/<tenant_id>/events`. Politika doručení odběru musí opakovat nejvýš po dobu politiky `provider_event_max_age_seconds` (výchozí 3 600 s), starší zprávu Marketing odmítne. Potvrzení odběru vyřídí Marketing sám z inboxu, v metrice `marketing_provider_events_total{type="subscription_confirmation"}`.
7. **Uživatel IAM** jen s touto politikou, klíč do správce klíčů pod `marketing/ses` (vlastnosti `access_key_id`, `secret_access_key`, `dkim_keys`, při Easy DKIM `{}`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["ses:SendEmail", "ses:SendRawEmail"], "Resource": ["arn:aws:ses:eu-central-1:<účet>:identity/info.<doména>", "arn:aws:ses:eu-central-1:<účet>:identity/news.<doména>", "arn:aws:ses:eu-central-1:<účet>:configuration-set/mk-*", "arn:aws:ses:eu-central-1:<účet>:tenant/*"] },
    { "Effect": "Allow", "Action": ["ses:GetAccount", "ses:GetEmailIdentity"], "Resource": "*" }
  ]
}
```

8. **Valkey**: uživatel ACL Marketingu potřebuje pro bránu na prefixu `mk:q:*` příkazy `EVALSHA`, `EVAL`, `GET`, `SET`, `HMGET`, `HSET`, `PEXPIRE`, `ZADD`, `ZREM`, `ZCARD`, `ZRANGE`, `ZREMRANGEBYSCORE` a `TIME`. Proces inbound nově dostává `VALKEY_URL` a `VALKEY_CA`.
9. **Egress**: worker na `email.eu-central-1.amazonaws.com:443` a `sns.eu-central-1.amazonaws.com:443`, inbound na `sns.eu-central-1.amazonaws.com:443`. Do allowlistu podle FQDN je v komponentě 443 na veřejné adresy, jména hlídá brána.

## Zapnutí v prostředí

Overlay přidá komponentu a hodnotu `SES_TENANTS`:

```yaml
components:
  - ../../components/ses
configMapGenerator:
  - name: marketing
    behavior: merge
    literals:
      - 'SES_TENANTS={"7e000000-0000-4000-8000-000000000001":{"ses_tenant":"mk-default","configuration_sets":{"transactional":"mk-default-transactional","bulk":"mk-default-bulk"},"topic_arns":["arn:aws:sns:eu-central-1:<účet>:mk-default-ses-events"],"dkim":{"mode":"easy"}}}'
```

`MARKETING_SENDERS` musí mít adresy na ověřených doménách. Konfigurace s neplatnou hodnotou proces nespustí. Stav po nasazení ukáže `GET /v1/delivery/status` (`provider: ses`, `sender_domains` po hodinové úloze `delivery.domain_status`).

## Zkušební odeslání a kontrola DKIM nad odhlášením (před ostrým provozem)

RFC 8058 vyžaduje, aby podpis DKIM pokrýval List-Unsubscribe a List-Unsubscribe-Post.

1. Ověřit vlastní testovací schránku v SES (v sandboxu nutné), založit odběratele s touto adresou a souhlasem a poslat mu zprávu proudem bulk s účelem (testovací odeslání šablony hlavičky odhlášení nemá).
2. Ve zdroji doručené zprávy najít hlavičku `DKIM-Signature` s `d=news.<doména>` a v tagu `h=` hledat `list-unsubscribe` a `list-unsubscribe-post`.
3. Pokud tam jsou, zůstává `"dkim":{"mode":"easy"}`.
4. Pokud chybí, přepnout na vlastní podpis: vygenerovat klíč `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048`, veřejný klíč publikovat jako TXT `mk1._domainkey.news.<doména>` (`v=DKIM1; k=rsa; p=<base64>`), soukromý klíč uložit do `marketing/ses` vlastnosti `dkim_keys` jako `{"<tenant_id>":{"news.<doména>":"<PEM>"}}` a v `SES_TENANTS` nastavit `"dkim":{"mode":"own","selector":"mk1"}`. Zpráva pak jde jako surová se dvěma podpisy (Easy DKIM a náš), náš pokrývá obě hlavičky. Test `test/ses.test.ts` to ověřuje nezávislým ověřovačem.
5. Zkontrolovat v Google Postmaster Tools ověření domény a DMARC pass.

## Rotace

- **Klíč IAM**: nový klíč do `marketing/ses`, ExternalSecret ho obnoví do hodiny, restart workeru, starý klíč v IAM deaktivovat a po dni smazat. Nejvýš po 90 dnech.
- **Klíč DKIM (vlastní režim)**: nový selektor (`mk2`) a TXT záznam, po propagaci DNS nový klíč do `dkim_keys` a selektor do `SES_TENANTS`, starý TXT nechat týden kvůli zprávám na cestě.

## Runbooky alertů

Míry odrazů a stížností jsou v procentech odeslaných zpráv za `reputation_window_hours` u tenantů s aspoň `reputation_min_sample` zprávami. Brána sama zpomalí (stav `slowed`, strop na `warmup_slowdown_percent`) nebo zastaví (`paused`). Stav, důvod, vzorek a míry s prahy ukáže `GET /v1/delivery/status` nebo obrazovka Stav doručení.

### MarketingComplaintRateHigh

**Příčina.** Míra stížností hromadných zpráv dosáhla 0,1 %, nad tím Gmail zhoršuje doručování. Typicky starý nebo importovaný seznam, nečekaný obsah nebo příliš časté zprávy.

**Diagnostika.** `marketing_delivery_reputation_rate{kind="complaint"}`, přehled kampaní s počty stížností (M8), `marketing_delivery_frequency_capped_total` ukáže, zda odběratelé dostávají mnoho zpráv.

**Postup.** Najít kampaň nebo segment se stížnostmi, segment vyčistit a adresy bez doručení déle než 12 měsíců vynechat. Stížnosti už jsou v potlačovacím seznamu a souhlas s obchodním sdělením je odvolaný (P4). Při trvání zvážit ruční zastavení s kódem `reputation_investigation`.

### MarketingComplaintRateCritical

**Příčina.** Míra stížností dosáhla 0,3 %, Gmail a Yahoo přestávají zprávy doručovat. Brána tenanta hromadné odesílání zastavila (`paused`, důvod `complaint_rate`).

**Diagnostika.** Stejně jako u MarketingComplaintRateHigh, navíc `marketing_delivery_warmup_transitions_total{to="paused"}` a audit `delivery.bulk_paused`.

**Postup.** Neobnovovat, dokud není příčina odstraněná. Gmail se ke zmírnění vrací až po 7 dnech pod prahem. Po obnovení nechat stav `slowed` a tempo snížit politikou `warmup_daily_limits`. Obnovení podle MarketingBulkSendingPaused.

### MarketingBounceRateHigh

**Příčina.** Míra trvalých odrazů dosáhla 2 %. Seznam obsahuje neexistující adresy, často import bez ověření nebo starý segment.

**Diagnostika.** `marketing_delivery_reputation_rate{kind="hard_bounce"}`, výsledky kampaní (`outcomes.bounced` v přehledu kampaně), `marketing_provider_events_total{type="hard_bounce"}`.

**Postup.** Segment vyčistit, odražené adresy jsou už potlačené. Při 5 % brána zastaví odesílání sama (`bulk_bounce_rate_pause_percent`).

### MarketingBulkSendingPaused

Hromadné odesílání tenanta stojí, transakční zprávy jdou dál. Obnovení až po odstranění příčiny tlačítkem Obnovit hromadné odesílání na obrazovce Stav doručení nebo přes `POST /v1/delivery/bulk-sending/resume` s `If-Match` z `ETag` stavu a tělem s kódem důvodu (`cause_resolved`, `false_alarm`, `provider_resolved`, `maintenance_finished`, `other`) a volitelnou poznámkou bez osobních údajů, u `other` povinnou, oprávnění `mk:delivery:manage` (admin). Ruční zastavení `POST /v1/delivery/bulk-sending/pause` má kódy `reputation_investigation`, `content_review`, `list_quality`, `provider_issue`, `planned_maintenance` a `other`. Obnovení vrátí stav `slowed` a okno reputace začne znovu. Audit `delivery.bulk_resumed` a `delivery.bulk_paused` nese `reason_code` a `note` (ADR-298).

### MarketingTransactionalQueueStuck

Potvrzení odběru čekají déle než 15 minut. Čekání pod touto hranicí spaluje rozpočet SLO odeslání (`observabilita.md#marketingtransactionalsendsloburn`). Zkontrolovat `sending_gate` ve stavu (blokace po obnově, `obnova-ze-zalohy.md`), alert `MarketingProviderAccountError`, `marketing_outbound_throttled_total{system="ses"}` a logy workeru. Bez Valkey transakční zprávy jdou lokálním bucketem, hromadné čekají (`MarketingQuotaBackendDown`).

### MarketingBulkQueueStalled

**Příčina.** Hromadné zprávy čekají déle než hodinu, přestože dnešní strop nahřívání není vyčerpaný a odesílání není zastavené. Vyčerpaný strop, okno odesílání řad a strop zpráv na odběratele zprávu odkládají záměrně a alert nespustí, protože odložená zpráva není splatná.

**Diagnostika.** `marketing_delivery_queue_oldest_seconds{stream="bulk"}`, `marketing_delivery_warmup{measure="usage_ratio"}`, `MarketingWorkerStalled` pro smyčku `delivery.dispatch`, `MarketingOutboundBackendDown`, `marketing_outbound_wait_seconds{system="ses",pool="bulk"}` a `marketing_provider_limit{kind="per_second"}`. Kódy odkladu `SELECT last_error_code, count(*) FROM delivery.outgoing WHERE status = 'queued' AND stream = 'bulk' GROUP BY 1`.

**Postup.** Zastavený dispečer nebo Valkey řešit podle jejich runbooků. Trvale plná rychlost účtu (`deferred_budget`, `throttled`) znamená, že objem kampaní překračuje limit poskytovatele. Požádat o vyšší limit SES nebo rozložit kampaně, zátěžový test ukazuje, že brána sama není úzkým hrdlem (`docs/marketing/data/vykon-odesilani.md`).

### MarketingDeliveryUncertain

Zpráva čeká na událost Send, protože spojení se SES spadlo po odeslání požadavku. Po `delivery_uncertain_resend_minutes` se pošle znovu sama. Trvá-li stav déle, zkontrolovat, že konfigurační sady publikují událost Send do SNS a že odběr SNS doručuje (alert `MarketingProviderEventsRejected`).

### MarketingDeliveryFailed

Zpráva skončila po `delivery_max_attempts` pokusech ve stavu `failed`, kód je v `last_error_code`. Po odstranění příčiny ji vraťte do fronty: `UPDATE delivery.outgoing SET status = 'queued', attempts = 0, available_at = now() WHERE status = 'failed' AND id = '<id>'` v transakci s nastaveným tenantem (`SELECT set_config('marketing.tenant_id', '<tenant>', true)`). Klíč deduplikace zůstává, zpráva tak neodejde dvakrát.

### MarketingProviderAccountError

SES odmítá odesílání pro stav účtu (`SendingPausedException`, `AccountSuspendedException`), přístup (`AccessDeniedException`, neplatný podpis nebo klíč) nebo chybějící konfigurační sadu či MAIL FROM. Kód je ve štítku `code`. Zprávy zůstávají ve frontě. Zkontrolovat konzoli SES (stav účtu a reputace tenanta), klíč pod `marketing/ses` a `SES_TENANTS`.

### MarketingProviderEventsRejected

Host inbound odmítá zprávy SNS. Důvod je ve štítku `reason` metriky `marketing_inbound_requests_total{source="provider"}`: `unknown_topic` (téma není v `topic_arns` tenanta), `stale` (zpráva starší než `provider_event_max_age_seconds`, například po výpadku inbound, politika doručení SNS opakuje déle), `untrusted_certificate` (certifikát mimo `sns.eu-central-1.amazonaws.com`), `bad_signature` a `unsupported_signature` (podvržená zpráva nebo SignatureVersion 1, odběr nastavit na verzi 2).

### MarketingSenderDomainUnhealthy

Úloha `delivery.domain_status` hlásí ztracené ověření domény, DKIM nebo vlastní MAIL FROM. Zkontrolovat záznamy DNS podle zřízení výše. Bez MAIL FROM a DKIM neprojdou požadavky Gmailu a Yahoo.

## Výměna poskytovatele

Záloha je Mailgun EU (ADR-272). Výměna je nový adaptér portu `EmailTransport` a hodnota `EMAIL_TRANSPORT`, moduly ani fronta se nemění. Potlačovací seznam je v Marketingu, u poskytovatele ho není třeba přenášet.
