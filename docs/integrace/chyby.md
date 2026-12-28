# Chyby

Chyby mají tvar `application/problem+json` (RFC 9457):

```json
{
  "type": "https://crm.example.cz/problems/validation",
  "title": "Neplatný požadavek",
  "status": 422,
  "detail": "…",
  "instance": "c0a8…",
  "errors": [{ "field": "owner_id", "message": "…" }]
}
```

Rozhoduje `type` a `status`, ne text. `title`, `detail` a `message` jsou přeložené pro lidi a mohou se měnit. `instance` je identifikátor korelace, uveďte ho při hlášení problému správci CRM.

| Status | Typ | Co dělat |
|---|---|---|
| 400, 422 | validation | Opravit pole podle `errors[].field`. Neopakovat beze změny. |
| 401 | unauthorized | Získat nový token, ověřit registraci klienta ([přihlášení](prihlaseni.md)). |
| 403 | forbidden, integration-operation-forbidden, integration-client-suspended | Neopakovat, kontaktovat správce CRM. |
| 404 | not-found | Záznam neexistuje nebo je mimo rozsah dat klienta. |
| 409 | conflict, invalid-transition, subject-anonymized, idempotency-in-progress | Stavový konflikt. Záznam načíst znovu. subject-anonymized znamená výmaz osobních údajů, k záznamu nejde připojit nová data. |
| 412 | precondition-failed | Jiná verze v `If-Match`, načíst znovu a zopakovat. |
| 429 | rate-limited | Čekat podle `Retry-After` ([kvóty](kvoty.md)). |
| 503 | module-disabled, upstream-throttled, connector-unavailable | Dočasné. Opakovat s odstupem, u upstream-throttled podle `Retry-After`. |
| 500 | internal | Opakovat s exponenciálním odstupem a stejným `Idempotency-Key`, při trvání nahlásit `instance`. |
