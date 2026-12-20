# Změna fází výmazu v registru modulů

Platí pro každé nasazení, které mění `erasurePhase` modulu nebo přidává modul s obsluhou výmazu. Poprvé B9 (ADR-89): audit dostal fázi 4, `core` a `leads` se posunuly do fáze 5.

## Proč

Modul `privacy` při schválení žádosti uloží plán fází do `privacy.module_runs` s číslem fáze u každého modulu (ADR-107). Další fáze i opakování se berou z uložených řádků. Účastník výmazu reaguje jen na fázi rovnou svému aktuálnímu `erasurePhase`. Žádost schválená před nasazením by tak čekala na moduly, které na uložené číslo fáze už nereagují, po lhůtě z politiky erasure_phase_timeout_hours by přešla do failed a opakování by skončilo stejně.

## Postup před nasazením do každého prostředí

1. Ověřit, že žádná žádost není rozpracovaná:

   ```sql
   SELECT status, count(*) FROM privacy.erasure_requests WHERE status IN ('approved', 'processing', 'failed') GROUP BY status;
   ```

2. Výsledek musí být prázdný. Žádost ve stavu processing nechat doběhnout, žádost ve stavu failed opakovat přes `/v1/privacy/erasure-requests/{id}/retry`, dokud neskončí completed. Žádosti ve stavu requested nevadí, plán vzniká až při schválení.
3. Nasadit. Během nasazení žádost neschvalovat.

Kontrolu provádí Dev A s adminem prostředí. Produkční data zatím nejsou (ADR-140), týká se to dev a staging.
