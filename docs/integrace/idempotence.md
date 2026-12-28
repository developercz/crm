# Idempotence

Operace, které zakládají záznam nebo mění stav (POST), vyžadují hlavičku `Idempotency-Key`. Použijte náhodné UUID pro každý logický zápis a stejnou hodnotu při opakování po výpadku spojení, časovém limitu nebo 5xx.

- Klíč platí 24 hodin pro klienta a operaci. Klíč jiného klienta nebo uživatele je jiný klíč.
- Opakování se stejným klíčem a stejným požadavkem vrátí původní stavový kód a aktuální stav záznamu s hlavičkou `Idempotent-Replayed: true`. Tělo odpovědi CRM neukládá, proto může opakování vrátit novější verzi záznamu.
- Stejný klíč s jiným tělem vrací 422 `idempotency-key-reused`, klíč, jehož požadavek ještě běží, 409 `idempotency-in-progress`.
- Úpravy (PATCH, PUT a změny stavu) vyžadují `If-Match` s verzí z hlavičky `ETag`. Jiná verze vrací 412, záznam načtěte znovu.
- Opakované založení odběru webhooků tajemství znovu nevrátí, tajemství je jen v první odpovědi.

Stránkování je kurzorem: odpověď seznamu nese `next_cursor`, který předáte v parametru `cursor`. Filtry a řazení jsou stejné jako pro webové rozhraní CRM a popisuje je kontrakt.
