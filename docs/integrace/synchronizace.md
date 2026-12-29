# Synchronizace kontaktů a leadů

Webhooky oznamují změny okamžitě (viz [Webhooky](webhooky.md)), ale doručení se může ztratit, například když příjemce nepřijímá déle, než CRM doručení opakuje (výchozí 72 hodin). Rekonciliace proto jednou denně dočte všechno, co se změnilo od posledního úspěšného běhu (ADR-234).

## Změny od času

```
GET /v1/contacts?updated_since=2026-12-28T00:00:00Z&sort=updated_at&limit=200
GET /v1/leads?updated_since=2026-12-28T00:00:00Z&sort=updated_at&limit=200&cursor=<next_cursor>
```

- `updated_since` vrátí záznamy, jejichž `updated_at` je v tomto okamžiku nebo později. Kontakt i lead vrací `updated_at`.
- Řazení `updated_at` (vzestupně) s kurzorem `next_cursor` projde všechny změny bez vynechání. Záznam, který se změní během procházení, se posune na konec a objeví se znovu. Zahoďte ho podle `version`, pokud už máte stejnou nebo novější.
- Kurzor platí jen pro stejné řazení. Seznam vrací jen záznamy v rozsahu dat klienta.

## Kde začít další běh

`updated_at` je čas zápisu v transakci CRM. Transakce, která začala před koncem vašeho běhu a skončila po něm, může mít čas dřívější, než kde jste skončili. Další běh proto začněte od času **začátku** předchozího úspěšného běhu minus rezerva 15 minut. Duplicity vyřeší porovnání `version`.

```
start = now()
for page in list(updated_since = last_start - 15 min, sort = updated_at): apply_if_newer(page)
last_start = start
```

## Co rekonciliace nevidí

- Lead nemá webhook úpravy, změny jeho údajů a polí spravovaných integrací ukáže jen `updated_since`.
- Výmaz osobních údajů má vlastní události a seznam oznámení výmazu s `updated_since` (viz [Výmaz osobních údajů](vymaz.md)).

## Aktivity a odpověď kontaktu

Odběr `activity.created` oznámí novou aktivitu. `GET /v1/activities/{id}` vrátí její druh (`call`, `email`, `meeting`, `note`, `order_status`), směr `direction` a odkazy. Příchozí aktivita (`direction: inbound`) u kontaktu nebo leadu znamená, že se kontakt ozval, a Marketing podle ní zastaví automatickou řadu (ADR-228, ADR-236). Směr je `null`, když ho zdroj nezná, a poznámka směr nemá nikdy.

## Jazyk komunikace

Kontakt a lead mají `preferred_locale`, kód jazyka BCP 47 (`cs`, `de`, `en-GB`) nebo `null`. Podle něj volte jazykovou variantu zprávy. Jazyk vlastní CRM, integrace ho čte (ADR-238).
