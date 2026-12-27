# Sandbox s anonymizovanou kopií produkce

Návrh prostředí sandbox a provozní postup anonymizace (ADR-213). Nástroj anonymizace je v repozitáři a otestovaný. Overlay
sandboxu, job obnovy a realm potřebují infrastrukturu mimo repozitář, proto jsou zatím jen navržené zde.

## Prostředí

- Overlay `deploy/overlays/sandbox` podle ADR-60 s vlastním namespace `crm-sandbox`, aplikací ArgoCD a digestem povýšeným jako
  do staging (ADR-117).
- Vlastní instance Postgresu (CloudNativePG nebo spravovaná), do které se obnovuje produkční záloha. Role crm_app a vlastník schémat
  jako v produkci (ADR-131), tajemství pod `crm-sandbox/api` a `crm-sandbox/migrate`.
- Vlastní Keycloak realm `crm-sandbox` přes Terraform s vlastními uživateli a rolemi. Produkční účty se do sandboxu nedostanou,
  id uživatelů z kopie zůstávají jen jako vlastníci záznamů a jejich jména a e-maily anonymizace přepíše.
- Vlastní bucket příloh bez kopie produkčních souborů. Metadata příloh zůstanou s anonymizovaným názvem, stažení skončí chybou.
- Konektory vypnuté kill switchem a bez tajemství: DocuSign, M365, Google, zápis do ERP, import. Konektor kurzů může číst veřejný
  lístek ČNB. Žádná odchozí pošta. NetworkPolicy egress jen na Keycloak sandboxu, Postgres sandboxu a www.cnb.cz:443.
- `CRM_ENVIRONMENT=sandbox` a `CRM_REQUIRE_ANONYMIZED=true`: API nenastartuje nad databází bez ověřeného běhu anonymizace
  v `platform.anonymization_runs`.
- Deník výmazů se v sandboxu neaplikuje a sandbox nemá klíč zapisovače produkčního deníku (ADR-148).

## Obnova sandboxu

1. Obnovit poslední produkční zálohu (PITR) do izolované databáze s názvem obsahujícím sandbox, například `crm_sandbox`, bez síťového
   přístupu aplikací a uživatelů. Kopie nese značku prostředí prod (ADR-140) a job migrací sandboxu ji dnes odmítne. Značka
   zatím hodnotu sandbox nezná, rozšíření je otevřený bod k rozhodnutí vlastníka (nová hodnota v `DB_ENVIRONMENTS` a změna
   kontroly značky v kopii jobem obnovy, s novým ADR k ADR-140).
2. Spustit job anonymizace s image API pod vlastníkem schémat:
   `DATABASE_URL=<kopie> SANDBOX_DATABASE_CONFIRM=crm_sandbox node dist/anonymize-cli.js`
   (v balíčku `pnpm --filter @crm/api anonymize-sandbox`). Nástroj odmítne databázi bez sandbox v názvu a bez potvrzení.
3. Nástroj v jedné transakci vyprázdní technická úložiště (outbox, inbox, klíče idempotence), přepíše osobní sloupce podle
   klasifikace v registru modulů a metadat vlastních polí a ověří, že žádná nahrazovaná hodnota nezůstala. Při nálezu transakci
   vrátí, vypíše sloupce a počty bez hodnot a skončí kódem 1. Kopii pak nezpřístupňovat a opravit klasifikaci.
4. Teprve po kódu 0 zpřístupnit databázi API sandboxu a nasadit overlay.
5. Sandbox obnovovat nejvýš po 30 dnech, starší kopii smazat. Žádost o výmaz podaná po obnově se do sandboxu nepropisuje.

## Co anonymizace dělá

- Klasifikace: každý modul v registru (`anonymization`) a platforma (`PLATFORM_ANONYMIZATION` v `apps/api/src/platform/anonymize.ts`)
  označí každý textový a JSON sloupec jako osobní se strategií, nebo bezpečný. Test `apps/api/test/anonymize.test.ts` selže
  na sloupci bez klasifikace, takže nový sloupec s osobními údaji neunikne.
- Strategie: jméno, příjmení, celé jméno, firma s právní formou, e-mail s doménou nahrazenou podle domény, telefon s předvolbou,
  DIČ a IČO, volný text stejné délky, neprůhledný identifikátor, název souboru s příponou, řetězce v JSON, vyprázdnění filtrů
  uložených pohledů. Vlastní pole podle metadat: u kontaktu a leadu každé textové pole a pole s příznakem osobního údaje,
  u firmy a obchodu pole s příznakem, stejně v historii změn vlastních polí.
- Náhrada je deterministická v rámci běhu (HMAC-SHA256), stejný e-mail kontaktu a leadu má stejnou náhradu a jedinečné indexy
  platí. Klíč vzniká náhodně pro jeden běh a nikam se neukládá, proto je náhrada nevratná.
- Id, cizí klíče, částky, data, stavy a konfigurace se nemění. Referenční integrita a počty záznamů zůstávají.

## Co musí potvrdit právník

- Zda je výsledek anonymizace, nebo pseudonymizace: deterministická náhrada zachovává shodnost hodnot uvnitř kopie, časy a strukturu
  vztahů, ze kterých může jít osobu odvodit z kontextu.
- Pokud pseudonymizace: právní základ zpracování v sandboxu, záznam o činnosti, okruh osob s přístupem a doba uchování kopie.
- Zda smí v sandboxu zůstat identifikátory ze zdrojových systémů (`origin_id`), id záznamů a časové údaje.
- Zda vyhovuje, že výmazy provedené po obnově sandboxu se do sandboxu nepropisují a kopie se nejvýš po 30 dnech nahradí.
- Zda smí sandbox obsahovat firmy OSVČ s anonymizovaným názvem a IČO, nebo je potřeba je vynechat.
