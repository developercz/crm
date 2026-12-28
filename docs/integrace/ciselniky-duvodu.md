# Číselníky důvodů

Diskvalifikace leadu a uzavření obchodu jako prohraného vyžadují kód důvodu z číselníku. Číselníky spravuje správce CRM, integrace je jen čte (ADR-47, ADR-220).

## Čtení

```
GET /v1/reason-codes?list=deal_loss
GET /v1/reason-codes?list=lead_disqualification
GET /v1/reason-codes?list=deal_loss&include_inactive=true
```

Operaci smí volat každý registrovaný klient, žádné oprávnění nepotřebuje. Bez `list` vrací oba číselníky, bez `include_inactive` jen aktivní položky, které jde zapsat. Položky jsou seřazené podle číselníku, pořadí a kódu.

```json
{
  "items": [
    { "list": "deal_loss", "code": "price", "label": "Cena", "label_translations": { "en": "Price" }, "active": true, "order": 30 }
  ]
}
```

- `code` je neměnný a ten se zapisuje. Ukládejte si kód, ne popis.
- `label` je ve výchozím jazyce firmy, `label_translations` nese překlady podle kódu jazyka. Vyberte překlad svého jazyka, jinak použijte `label`.
- Položku správce může deaktivovat (`active: false`). Nový zápis s ní neprojde, záznamy ji ale nesou dál, proto ji pro zobrazení načtete s `include_inactive=true`.
- Číselníky se mění zřídka. Stačí je načíst při startu integrace a obnovit, když zápis vrátí 422 u kódu důvodu.

Cesta `/v1/settings/reason-codes` je správa číselníků a integrace ji volat nesmí (403 `integration-operation-forbidden`).

## Diskvalifikace leadu

Oprávnění klienta `crm:leads:write`. Povolené přechody do `disqualified` jsou z `new`, `contacted` a `qualified`.

```
POST /v1/leads/{id}/status
If-Match: "3"
Idempotency-Key: 6b0d1c5e-2f43-4d7a-9a51-0c3f2b9e8d11

{ "status": "disqualified", "reason_code": "no_longer_interested" }
```

## Uzavření obchodu jako prohraného

Oprávnění klienta `crm:deals:write`. Cílová fáze je fáze pipeline obchodu s `is_lost: true` (`GET /v1/pipelines`). Prohra nemá brány, takže ji klient provede z kterékoli otevřené fáze.

```
POST /v1/deals/{id}/stage
If-Match: "5"
Idempotency-Key: 0e3a8f61-7c2d-4b9e-8f14-5a6d7c8b9e01

{ "stage_id": "<id prohrané fáze>", "closed_at": "2026-12-28", "loss_reason_code": "price", "loss_note": "Konkurence levnější o 15 %" }
```

## Odpovědi

| Odpověď | Význam |
|---|---|
| 422 validation | Chybí kód důvodu nebo `closed_at`, kód neexistuje nebo je neaktivní. |
| 409 invalid-transition | Přechod není povolený, například lead už je konvertovaný. |
| 412 precondition-failed | Záznam se mezitím změnil, načtěte ho znovu a použijte aktuální verzi v `If-Match`. |
| 403 forbidden | Znovuotevření leadu nebo obchodu a oprava důvodu uzavřeného obchodu jsou jen pro uživatele CRM. |
