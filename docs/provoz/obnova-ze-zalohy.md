# Obnova databáze ze zálohy

Postup pro obnovu Postgresu CRM z WAL archivu (PITR) nebo ze zálohy. Řídí se ADR-59, ADR-133, ADR-148 a ADR-159.

## Proč je to potřeba

Obnova k času před dokončeným výmazem osobních údajů vrátí anonymizovaná data i bez záznamu o žádosti. Proto se každý dokončený výmaz zapisuje do deníku výmazů mimo databázi. Deník je samostatný bucket úložiště S3, oddělený od bucketu příloh (ADR-148). Objekty se jmenují `erasure-journal/<id žádosti>.json` a nesou jen id žádosti, typ a id subjektu, typy a id zahrnutých záznamů a čas dokončení, žádné osobní údaje. Obnova databáze deník nevrátí ani nesmaže.

- API zapisuje deník odběratelem `privacy.erasure_journal` klíčem zapisovače. Klíč smí jen `PutObject` a `HeadObject`. Položka se zapisuje kanonicky s kontrolním součtem SHA-256. Stejnou položku zápis nechá, jiný obsah pod stejným klíčem odmítne a odběratel skončí v dead letter s alertem `CrmInboxDeadLetterErasure` (`docs/provoz/dead-letter-replay.md`).
- Nástroje `reapply-erasures` a `erasure-journal verify` čtou deník klíčem čtenáře, který smí jen `ListBucket` a `GetObject`. Nejdřív ověří všechny položky v obou umístěních proti schématu `docs/provoz/schemas/erasure-journal-entry.v1.json` (v image `/app/contract/erasure-journal-entry.v1.json`) a shodě názvu objektu s `request_id`. Jediná neplatná nebo rozporná položka zastaví celé uplatnění, `reapply-erasures` neuplatní nic a skončí kódem 1 (ADR-159).
- Bez bucketu deníku a obou klíčů API ani nástroje nenaběhnou. Stejný bucket nebo stejný klíč jako u příloh start zastaví.

## Postup

1. Zastavit provoz: v ArgoCD vypnout automatickou synchronizaci a škálovat `crm-api` na 0 replik. Web může běžet, bez API nic nezapíše.
2. Obnovit databázi podle postupu CloudNativePG nebo poskytovatele na zvolený čas.
3. Spustit migrace, pokud obnovená databáze je ve starší verzi schématu: job `crm-api-migrate` ze stejného digestu image, jaký běží v prostředí. Job ověří značku prostředí databáze (`platform.database_environment`) proti proměnné `CRM_DB_ENVIRONMENT` z overlay a při neshodě skončí dřív, než cokoli změní (ADR-140). Obnova do prázdné instance značku nemá, první běh jobu ji zapíše z overlay, proto job spouštět jen z overlay cílového prostředí.
4. Znovu uplatnit výmazy: Job `reapply-erasures` podle části Spuštění nástrojů s příkazem `["node", "dist/reapply-erasures-cli.js"]`. Výstup jsou řádky o uplatněných nebo neplatných položkách a poslední řádek JSON s `applied`, `requests`, `counts` po modulech, `legacy` (počet položek přečtených ze starého prefixu v bucketu příloh) a `invalid`. Opakované spuštění je bezpečné.
5. Pokud Job skončil kódem 1 (`applied` false), neuplatnil se žádný výmaz. Aplikaci nepouštět k provozu, postupovat podle části Neplatná položka deníku a Job spustit znovu. Dokud Job neskončí kódem 0, databáze může obsahovat osobní údaje vymazaných subjektů.
6. Zkontrolovat v auditu záznamy `privacy.erasure_reapplied` pro každou žádost z deníku.
7. Vrátit `crm-api` na původní počet replik a zapnout automatickou synchronizaci.
8. Ověřit partition aktivit. Partition založené po čase obnovy obnova nevrátí, úloha `activities.partitions` je doplní při prvním běhu po startu API. Ukazatel `crm_activities_partitions_missing` má být nula (`docs/provoz/partition-aktivit.md`).

## Neplatná položka deníku

Výstup Jobu uvádí položku jen zdrojem (`journal` je samostatný bucket, `legacy` starý prefix v bucketu příloh), názvem objektu a důvodem. Obsah se nevypisuje.

| Důvod | Význam |
|---|---|
| `invalid_json` | objekt není JSON |
| `schema` | chybí pole, pole navíc, typ záznamu mimo `contact` a `lead`, id není UUID nebo čas není ve formátu date-time |
| `key_mismatch` | název objektu nesedí s `request_id` v obsahu |
| `completed_at` | čas dokončení nejde přečíst |
| `conflict` | stejná žádost má v samostatném bucketu a ve starém prefixu jiný obsah |

1. Aplikaci nepouštět k provozu, dokud položka není vyřešená. Uplatnění se zastavilo celé, takže se nečeká jen na jednu položku, ale na všechny výmazy z deníku.
2. Ve verzovaném bucketu deníku vypsat verze objektu a obnovit poslední platnou verzi. S Object Lock předchozí verze nikdo nesmazal. Obnovu verze dělá správce úložiště mimo klíče API i čtenáře.
3. U rozporu (`conflict`) porovnat obě verze s žádostí v databázi (`privacy.erasure_requests`, `included_records` a `completed_at`). Platí obsah, který odpovídá žádosti. Druhou kopii ve starém prefixu smaže správce úložiště, v samostatném bucketu obnoví platnou verzi.
4. Neplatnou položku, kterou opravit nejde, zapsat do incidentu s názvem objektu a rozhodnutím vlastníka. Nástroj položku přeskočit neumí. Odstranit ji z deníku smí jen správce úložiště mimo klíče CRM po rozhodnutí vlastníka, a to jen ve verzovaném bucketu, kde předchozí verze zůstane jako stopa. Odstranění znamená, že výmaz jejích záznamů se po obnově neuplatní, proto se záznamy z dokončené žádosti v databázi (`included_records`) ověří a případně se podá nová žádost o výmaz.
5. Spustit Job `reapply-erasures` znovu. Kód 0 znamená, že všechny položky platí a všechny výmazy se uplatnily.

## Kontrola deníku

Příkaz `erasure-journal verify` porovná deník s dokončenými žádostmi v databázi. Spouští se Jobem podle části Spuštění nástrojů s příkazem `["node", "dist/erasure-journal-cli.js", "verify"]` a výstup je jeden řádek JSON:

- `completed` počet dokončených žádostí v databázi, `journal_entries` platné položky v samostatném bucketu, `legacy_entries` položky jen ve starém prefixu
- `missing` id dokončených žádostí bez položky v deníku, `legacy_only` id žádostí, které drží jen starý prefix
- `journal_only` položky bez žádosti v databázi, po obnově ze zálohy běžné
- `invalid` neplatné položky ve tvaru jako u `reapply-erasures`
- `ok` true, když `missing`, `legacy_only` i `invalid` jsou prázdné. Kód ukončení 0 při `ok`, jinak 1.

Žádost dokončená v posledních minutách může v deníku chybět, protože odběratel `privacy.erasure_journal` ji ještě nezpracoval. Trvale chybějící položka znamená dead letter odběratele, postup je v `docs/provoz/dead-letter-replay.md`. Kontrola se spouští po převodu deníku (viz níže), při testu obnovy a vždy před odstraněním starého prefixu.

## Přechod ze starého prefixu v bucketu příloh (ADR-148)

Před ADR-148 zapisovalo API deník do bucketu příloh pod prefixem `erasure-journal/` klíčem příloh. Přechod nepotřebuje ruční kopírování a během něj ani po něm obnova funguje.

- Úloha plánovače `privacy.erasure_journal_migrate` běží po startu API a pak každou hodinu. Každou položku starého prefixu ověří proti schématu, zapíše ji kanonicky do samostatného bucketu, ověří SHA-256 zapsaného objektu a teprve potom ji ze starého prefixu smaže. Položku, kterou mezitím zapsal pod staré verze během rolling deploy i do nového bucketu, jen porovná. Opakovaný běh je bezpečný.
- Neplatnou položku nebo rozpor úloha nechá ve starém prefixu a skončí chybou `Převod deníku výmazů nechal ve starém prefixu …` v logu API s názvy objektů a důvody. Řeší se jako neplatná položka deníku výše.
- `reapply-erasures` a `erasure-journal verify` čtou samostatný bucket i starý prefix. Položka jen ve starém prefixu platí. Stejná položka v obou umístěních se uplatní jednou, rozdílný obsah je `conflict`.

Postup v každém prostředí:

1. Před nasazením založit bucket deníku a klíče podle části Úložiště a uložit je do správce klíčů (`crm/erasure-journal-writer`, `crm/erasure-journal-reader`). Bez nich nová verze API nenaběhne a rolling deploy se zastaví na prvním podu, staré pody běží dál.
2. Nasadit verzi s ADR-148. Po dokončení rolling deploy počkat na první hodinový běh úlohy, nebo ověřit v logu API, že úloha po startu podu proběhla bez chyby.
3. Spustit `erasure-journal verify`. Očekává se `legacy_entries` 0, `legacy_only` prázdné a `ok` true.
4. Starý prefix pak zůstane prázdný. Po ověření ve všech prostředích ho lze z politiky klíče příloh odebrat a čtení starého prefixu z kódu odstranit, rozhodne vlastník.

## Spuštění nástrojů

Joby nástrojů běží v image API se stejným digestem jako běžící `crm-api`, s ConfigMap `crm-api` a tajemstvím `crm-erasure-tools`, ne s tajemstvím `crm-api`. Tajemství `crm-erasure-tools` nese přístup role API `crm_app` k databázi (ADR-131), klíč úložiště příloh, protože výmaz příloh maže soubory, a klíč čtenáře deníku. Klíč zapisovače deníku ani tajemství Keycloaku nedostane. Štítek `crm-api-tools` propouští NetworkPolicy `crm-api` k databázi a úložišti. Job se do overlay nepřidává, ArgoCD by ho spouštělo při každé synchronizaci.

```
NS=crm-prod   # crm-dev, crm-staging nebo crm-prod podle overlay
DIGEST=$(kubectl -n "$NS" get deploy crm-api -o jsonpath='{.spec.template.spec.containers[0].image}')
```

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  generateName: crm-erasure-
  namespace: <hodnota NS>
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 1800
  ttlSecondsAfterFinished: 86400
  template:
    metadata:
      labels:
        app.kubernetes.io/name: crm-api-tools
    spec:
      serviceAccountName: crm-api
      automountServiceAccountToken: false
      restartPolicy: Never
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: erasure
          image: <hodnota DIGEST>
          command: ["node", "dist/reapply-erasures-cli.js"]
          envFrom:
            - configMapRef:
                name: crm-api
            - secretRef:
                name: crm-erasure-tools
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          resources:
            requests: { cpu: 50m, memory: 128Mi }
            limits: { memory: 256Mi }
```

Pro kontrolu deníku se `command` nahradí `["node", "dist/erasure-journal-cli.js", "verify"]`. Job vytvořit `kubectl -n "$NS" create -f`, výstup přečíst `kubectl -n "$NS" logs job/<název>`. Kontrola `deploy/check-erasure-journal.py` v CI hlídá, že tajemství `crm-api` nese jen klíč zapisovače a `crm-erasure-tools` jen klíč čtenáře.

Lokálně nástroje spouští služba `local-erasure-tools` (`docs/provoz/lokalni-prostredi.md`).

## Úložiště

Bucket deníku a jeho klíče zakládá provoz mimo repozitář. Název bucketu je v overlay (`ERASURE_JOURNAL_S3_BUCKET`, například `crm-prod-erasure-journal`), endpoint API převezme z `S3_ENDPOINT`, jiný se nastaví v `ERASURE_JOURNAL_S3_ENDPOINT`.

- Samostatný bucket na prostředí, ne prefix v bucketu příloh.
- Bez pravidla životního cyklu, které objekty nebo jejich verze maže.
- V produkci Object Lock (režim compliance, nebo governance bez práva obejít retenci pro klíče CRM) nebo aspoň verzování. Object Lock se zapíná při založení bucketu. Retence pokrývá aspoň dobu PITR, 30 dní, doporučeně trvale.
- Bez CORS a bez přístupu z prohlížečů, předpodepsané URL do bucketu deníku API nevydává.
- Šifrování na straně úložiště jako u příloh (ADR-106).
- Kontrolní součty SHA-256 u `PutObject` a vracení součtu přes `HeadObject` s `ChecksumMode` (ADR-129). Úložiště, které součet nevrátí, zápis deníku odmítne jako rozpor.
- Klíč zapisovače (`crm/erasure-journal-writer`, v tajemství `crm-api`): jen `s3:PutObject` a `s3:GetObject` pro `HeadObject` nad `erasure-journal/*`. Bez `DeleteObject`, `DeleteObjectVersion`, `PutObjectRetention`, `PutObjectLegalHold` a `BypassGovernanceRetention`. V S3 vyžaduje `HeadObject` právo `GetObject`, proto zapisovač technicky může objekt číst. Deník osobní údaje nenese.
- Klíč čtenáře (`crm/erasure-journal-reader`, v tajemství `crm-erasure-tools`): jen `s3:ListBucket` a `s3:GetObject`.
- Klíč příloh (`crm/storage`) do bucketu deníku přístup nemá. Pro převod starého prefixu potřebuje v bucketu příloh nad `erasure-journal/*` právo `GetObject`, `ListBucket` a `DeleteObject` jako dosud.
- Ruční kontrola ve staging po založení (bod 7 testovacího plánu v `docs/bezpecnost/threat-model.md`): klíčem zapisovače nejde objekt smazat ani přepsat uzamčenou verzi, klíčem čtenáře nejde zapisovat, klíčem příloh nejde do bucketu deníku vůbec. Výsledek zapsat do záznamu testu. S3Mock práva klíčů neověřuje, proto jen ručně.
- Test obnovy se dělá čtvrtletně podle zásad zálohování a ověří i tento postup včetně `erasure-journal verify`.
