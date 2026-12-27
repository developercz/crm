# Balíčky konfigurace v gitu

Volitelná cesta k revizi konfigurace v PR (ADR-211). Balíček stažený v nastavení Konfigurace (`GET /v1/settings/config/export`)
se uloží jako `config/<prostředí>/<název>.json`, například `config/staging/2026-12-27.json`, a PR ukáže rozdíl položek.

- CI s testy API ověří každý balíček schématem `docs/config/config-package.v1.schema.json`, otisky položek a verzi kontraktu
  (`apps/api/test/config-package.test.ts`). Balíček z novější verze kontraktu, než má větev, neprojde.
- Do prostředí se balíček dostane jen nahráním v nastavení Konfigurace cílového prostředí, s náhledem rozdílů a schválením
  podle politiky. CI ani žádný jiný systém nemá síťovou cestu do API prostředí a tajemství pro zápis konfigurace.
- Balíček nenese data záznamů, osobní údaje, tajemství ani uživatele. Přesto ho reviduje druhá osoba, protože mění oprávnění
  rolí a politiky.

Postup je v `docs/provoz/konfigurace.md`.
