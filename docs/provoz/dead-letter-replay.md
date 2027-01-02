# Dead letter a replay-cli

Postup při alertu dead letter, přehrání a uzavření položek nástrojem replay-cli. Řídí se ADR-135, ADR-158, ADR-36, ADR-61, ADR-131, ADR-137 a ADR-142.

## Jak to funguje

Relay doručuje události z `platform.outbox` odběratelům a stav každého odběratele drží v `platform.inbox`. Odběratel, který selže pětkrát po sobě, skončí ve stavu `dead` a relay ho už nevolá. Ostatní odběratelé události běží dál a událost se označí jako doručená.

- Úklid `platform.housekeeping` maže doručené události po 30 dnech po dávkách (ADR-326), ale událost, na kterou odkazuje řádek inboxu ve stavu `dead`, nechá. Data pro replay tak zůstanou i po 30 dnech. Záznamy `processed` ostatních odběratelů se po 30 dnech mažou dál.
- Replay vrátí zvolené položky ze stavu `dead` do `failed` s nulovým počtem pokusů. U už doručené události vyplní `redelivery_handlers`, relay pak událost doručí jen zvoleným odběratelům a sloupec po doručení vynuluje. Ostatní odběratelé se znovu nespustí, i když jejich záznam `processed` úklid smazal. Nový odběratel přidaný po vzniku události ji také nedostane.
- Odběratel modulu vypnutého kill switchem čeká ve stavu `failed` s kódem `module_disabled` a do dead letter se kvůli vypnutí nedostane (ADR-137). Takové položky replay-cli nevypisuje ani nepřehrává. Přehraná položka vypnutého modulu počká, dokud se modul nezapne.
- Položku, kterou přehrát nejde, protože událost v outboxu už neexistuje nebo odběratel není v registru, operátor uzavře příkazem `close` (ADR-158). Řádek zůstane v inboxu ve stavu `closed` s časem a kódem příčiny, nepočítá se do metriky a alert zhasne. Relay uzavřenou položku nevolá a uzavřená položka nedrží událost před úklidem. Úklid ji smaže 30 dní po uzavření, záznam o uzavření s důvodem zůstává v auditu (ADR-327, `docs/provoz/uchovani-front.md`).
- Replay ani uzavření nejsou operace API (ADR-135). Spouští je operátor s přístupem k nasazení jako Job v image API.

## Alert

| Alert | Podmínka | Severity |
|---|---|---|
| `CrmInboxDeadLetter` | `max by (handler) (crm_inbox_dead) > 0` 5 minut, kromě odběratelů výmazu | warning |
| `CrmInboxDeadLetterErasure` | totéž pro odběratele `erasure:<modul>` a `privacy.*` | critical |

Metrika `crm_inbox_dead{handler}` je na portu 9000 (`/metrics`). Každý pod hlásí stejný počet z databáze. Řada existuje pro každého odběratele z registru i s nulou a navíc pro odběratele, který z registru zmizel, ale položky dead ještě má.

Odběratelé výmazu mají lhůtu fáze (ADR-83) a `privacy.erasure_journal` zapisuje deník výmazů pro obnovu ze zálohy (ADR-133). Položka dead u nich znamená, že výmaz nemusí doběhnout nebo chybí v deníku (threat model P3), proto severity critical.

## Postup při alertu

1. **Zjistit položky.** Spustit Job s příkazem `list` (viz Spuštění). Výstup jsou řádky JSON: `handler`, `event_id`, `type`, `version`, `occurred_at`, `attempts`, `error_code`, `event_retained` a `known_handler`. Poslední řádek nese `count`. Data události ani text výjimky výstup nenese.
2. **Najít příčinu.** `error_code` je hodnota `last_error` ve tvaru `typ:kód:id pokusu`, například `DatabaseError:23505:<uuid>` nebo `Error:handler_error:<uuid>` (ADR-142). Podrobnosti chyby jsou v logu API v záznamu `odběratel události selhal` se stejným `attempt_id`, spolu s `handler`, `event_id` a `correlation_id`. Řádek zapsaný starým podem před vydáním 1 úkolu B6 se vypíše jako `unclassified` a příčinu je třeba hledat v logu podle odběratele a času. Text výjimky se nikam nekopíruje.
3. **Opravit příčinu.** Typicky nasadit opravu odběratele, obnovit nedostupnou závislost (úložiště, Keycloak, ERP) nebo opravit data. Replay bez opravy jen vrátí položku po dalších pěti pokusech do dead.
4. **Počkat na dokončení nasazení.** Replay se nesmí spustit během rolling deploy. Pody staré verze `redelivery_handlers` neznají a doručily by přehranou událost všem odběratelům. Ověřit, že všechny pody `crm-api` běží na novém digestu (`kubectl rollout status deploy/crm-api`).
5. **Přehrát.** Spustit Job s příkazem `replay` pro odběratele a zvolené události, nebo s `--all` pro všechny položky dead jednoho odběratele. Povinné je id uživatele CRM, který přehrání provádí, a důvod, tedy číslo požadavku nebo incidentu. Do důvodu nepatří osobní údaje.
6. **Ověřit.** Relay položku zpracuje do několika sekund. `crm_inbox_dead{handler="…"}` klesne a příkaz `list` položku už nevypíše. V auditu (`GET /v1/audit?action=platform.dead_letter_replayed`, oprávnění `crm:audit:read`) je za každou přehranou položku záznam s uživatelem, důvodem, `entity_type` inbox a `entity_id` ve tvaru `<handler>:<event_id>`. Všechny záznamy jednoho běhu mají stejné `correlation_id`, které vypíše i nástroj.

## Příkazy

```
node dist/replay-cli.js list [--handler <odběratel>] [--limit <počet>]
node dist/replay-cli.js replay --handler <odběratel> (--event <event_id> ... | --all) --actor <id uživatele CRM> --reason <číslo požadavku nebo incidentu>
node dist/replay-cli.js close --handler <odběratel> (--event <event_id> ... | --all) --actor <id uživatele CRM> --reason <číslo požadavku nebo incidentu>
```

- `--event` lze opakovat. `--all` vezme všechny položky dead odběratele v okamžiku spuštění.
- Operátor (`--actor`) u `replay` i `close` musí být aktivní uživatel v `platform.users` (stav z Keycloaku, ADR-138), jehož role mají oprávnění `crm:settings:admin` z katalogu rolí (ADR-158). Jinak nástroj nic nezmění, skončí kódem 2 a zapíše audit s výsledkem `denied` pod akcí příkazu (ADR-149). Identitu zadává operátor sám, kdo Job vytvořil, eviduje audit Kubernetes.
- Výstup `replay` je jeden řádek JSON se seznamy `replayed`, `orphaned` a `rejected` (důvod `unknown_handler` nebo `not_dead`) a s `correlation_id`.
- Kód ukončení 0 znamená vše přehráno nebo uzavřeno, 1 něco osiřelo nebo bylo odmítnuto (ostatní položky se zpracovaly), 2 chybné parametry nebo operátor bez oprávnění (nic se nezměnilo).
- Opakované spuštění je bezpečné. Položka, která už není dead, se odmítne s `not_dead` a nic se nezmění.

Výsledky, které vyžadují rozhodnutí:

- `orphaned`: řádek outboxu už neexistuje, protože ho smazal úklid před nasazením B1. Událost přehrát nejde. Rozhodnout podle typu události, zda je potřeba ruční náprava v modulu odběratele, a potom položku uzavřít příkazem `close` (viz Uzavření).
- `unknown_handler`: odběratel v aktuálním registru není (byl přejmenován nebo odebrán). Přehrání by položku nechalo ve stavu failed navždy. Po případné ruční nápravě položku uzavřít příkazem `close`.

## Uzavření položky, kterou nejde přehrát

Příkaz `close` uzavře položku dead, jejíž událost v outboxu už neexistuje (příčina `orphaned`) nebo jejíž odběratel není v aktuálním registru (příčina `unknown_handler`). V tomto pořadí se příčina určuje, odběratel mimo registr má přednost. Ve výpisu `list` jde o položky s `event_retained` false nebo `known_handler` false.

1. Ověřit, že náprava v modulu odběratele proběhla nebo není potřeba, a zapsat rozhodnutí do požadavku nebo incidentu.
2. Spustit Job s příkazem `close` se stejnými parametry jako `replay`: `--handler`, `--event` nebo `--all`, `--actor` a `--reason`. Kontrola operátora je stejná jako u přehrání.
3. Ověřit výstup a audit. Výstup je jeden řádek JSON se seznamy `closed` (s `cause`) a `rejected` (důvod `replayable` nebo `not_dead`) a s `correlation_id`. V auditu (`GET /v1/audit?action=platform.dead_letter_closed`) je za každou položku záznam s uživatelem, `entity_id` ve tvaru `<handler>:<event_id>` a důvodem ve tvaru `<příčina>: <text operátora>`. `crm_inbox_dead{handler}` klesne a alert zhasne.

Přehratelnou položku (událost existuje a odběratel je v registru) `close` odmítne s `replayable` a nic nezmění, taková položka se má přehrát. S `--all` se uzavřou jen nepřehratelné položky odběratele, ostatní se odmítnou a nástroj skončí kódem 1. Uzavření vynuluje `last_error`, protože může nést text výjimky (ADR-142). Uzavřená položka zůstává v `platform.inbox` trvale jako stopa a znovu otevřít ani přehrát ji nejde.

## Spuštění v clusteru

Job běží v image API se stejným digestem jako běžící `crm-api`, s ConfigMap `crm-api` a tajemstvím `crm-api`. Tedy pod databázovou rolí API `crm_app` (ADR-131), která smí číst uživatele a oprávnění rolí, měnit inbox a outbox a audit jen přidávat. Jiná role ani tajemství potřeba nejsou. Štítek `crm-api-tools` propouští NetworkPolicy `crm-api` k databázi a služba `crm-api` ho nevybírá. Job se do overlay nepřidává, ArgoCD by ho spouštělo při každé synchronizaci.

```
NS=crm-prod   # crm-dev, crm-staging nebo crm-prod podle overlay
DIGEST=$(kubectl -n "$NS" get deploy crm-api -o jsonpath='{.spec.template.spec.containers[0].image}')
```

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  generateName: crm-replay-
  namespace: <hodnota NS>
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 600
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
        runAsUser: 65532
        runAsGroup: 65532
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: replay
          image: <hodnota DIGEST>
          command: ["node", "dist/replay-cli.js", "list"]
          envFrom:
            - configMapRef:
                name: crm-api
            - secretRef:
                name: crm-api
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          resources:
            requests: { cpu: 50m, memory: 128Mi }
            limits: { memory: 256Mi }
```

Pro přehrání nebo uzavření se `command` nahradí například `["node", "dist/replay-cli.js", "replay", "--handler", "privacy.erasure_journal", "--all", "--actor", "<id>", "--reason", "INC-123"]`. Job vytvořit `kubectl -n "$NS" create -f`, výstup přečíst `kubectl -n "$NS" logs job/<název>`. Job s `backoffLimit: 0` se po chybě neopakuje, opakování je rozhodnutí operátora.

Image API je distroless bez shellu (ADR-168). `command` je vždy pole začínající `node`, přesměrování a řetězení příkazů přes shell nejde a `kubectl exec` do shellu podu také ne. Job běží pod uživatelem 65532 jako pod API.

## Lokálně

```
pnpm --filter @crm/api build
DATABASE_URL=… pnpm --filter @crm/api replay list
```

Ostatní proměnné prostředí jsou stejné jako pro API (`apps/api/src/platform/config.ts`).
