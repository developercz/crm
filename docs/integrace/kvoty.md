# Kvóty

Každý klient má vlastní token bucket. Kapacita je nárazová rezerva požadavků, doplňování je počet požadavků za minutu. Výchozí hodnoty určují politiky CRM (120 a 600), správce je může klientovi upravit. Některé operace stojí víc tokenů, cena je v popisu operace. Navíc platí denní strop požadavků klienta (výchozí 100 000), den je kalendářní den v pásmu firmy. Do stropu se počítá každý ověřený požadavek, i neúspěšný.

## Hlavičky

Každá odpověď klientovi, i chybová, nese hlavičky podle draftu IETF httpapi-ratelimit-headers verze 12:

```
RateLimit-Policy: "integration";q=120;w=12
RateLimit: "integration";a=87;w=4
```

- `q` je kapacita bucketu, `w` počet sekund, za který se prázdný bucket doplní.
- `a` je počet dostupných tokenů, `w` v hlavičce RateLimit počet sekund do plného doplnění.

Draft se ještě může změnit. Pokud se po vydání RFC změní zápis, CRM to ohlásí podle [zásad změn](zmeny-verzi.md).

## 429

Překročení kvóty nebo denního stropu vrací 429 s typem `rate-limited` a hlavičkou `Retry-After` v celých sekundách. Požadavek nic nezměnil a klíč idempotence se nerezervoval, opakujte ho se stejným `Idempotency-Key` po uplynutí `Retry-After`. Doporučení: řiďte dávky podle `r` a při 429 čekejte nejméně `Retry-After` s náhodnou složkou.
