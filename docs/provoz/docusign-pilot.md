# DocuSign a právní kontrola v pilotu

Postup pro provoz a admina pilotu. Řídí se ADR-51, ADR-54, ADR-63, ADR-80, ADR-88 a ADR-144, zadání C8 v `docs/plan/zadani/zadani-integrace-a-import.md`.

## Shrnutí

- Pilot používá demo prostředí DocuSign. Produkční účet se v pilotu nepoužije (ADR-144).
- Podpisy v demo prostředí nejsou právně závazné. Skutečné smlouvy se v pilotu podepisují mimo CRM a podepsaná verze se nahraje jako příloha obchodu.
- Prostředí pilotu má definici právní kontroly bez fáze podpisu. Fáze `signature` jde použít jen se zapnutým konektorem DocuSign, který v pilotu zapnutý není. Skutečnou smlouvu tak nejde omylem odeslat do demo prostředí.
- Konektor DocuSign (C3) zatím neexistuje. Konfigurace prostředí a tajemství jsou pro něj připravené.

## Prostředí DocuSign v konfiguraci nasazení

API čte prostředí z ConfigMap `crm-api` a tajemství z ExternalSecret (`apps/api/src/platform/config.ts`, skupina `docusign`).

| Proměnná | Kde | Význam |
|---|---|---|
| `DOCUSIGN_ENVIRONMENT` | ConfigMap, každé overlay | `demo` nebo `production`. Výchozí `demo`. V pilotu všude `demo`. |
| `DOCUSIGN_ENABLED` | ConfigMap, base `false`, komponenta `components/docusign` `true` | Zapnutí konektoru. Vypnutý konektor nemá účet ani tajemství. |
| `DOCUSIGN_OAUTH_HOST` | ConfigMap, nepovinné | Hostitel OAuth. Bez hodnoty se odvodí z prostředí: `account-d.docusign.com` pro demo, `account.docusign.com` pro production. Jiná hodnota zastaví start. |
| `DOCUSIGN_BASE_URI` | ConfigMap overlay | Základní URI REST API účtu bez cesty. Demo má jediné `https://demo.docusign.net`, produkční účet má regionální adresu `https://<region>.docusign.net`, kterou vrací userinfo. Adresa z jiného prostředí zastaví start. |
| `DOCUSIGN_ACCOUNT_ID` | ConfigMap overlay | Id účtu. Není tajemství. |
| `DOCUSIGN_INTEGRATION_KEY` | ConfigMap overlay | Integrační klíč aplikace. Není tajemství. |
| `DOCUSIGN_USER_ID` | ConfigMap overlay | Id uživatele, za kterého služba podepisuje přihlášení. Způsob přihlášení (předpoklad JWT grant se souhlasem uživatele) dodá C3. |
| `DOCUSIGN_PRIVATE_KEY` | tajemství `crm/docusign`, vlastnost `private_key` | Soukromý klíč RSA v PEM k integračnímu klíči. Neplatný klíč zastaví start. |
| `INBOUND_SECRET_DOCUSIGN` | tajemství `crm/docusign`, vlastnost `connect_hmac_key` | Klíč HMAC pro Connect. Sdílí ho konektor s ověřovačem zdroje `docusign` na hostu inbound (ADR-141). Při rotaci lze dočasně uložit dvě hodnoty oddělené čárkou. |

Zapnutý konektor bez kterékoli hodnoty z tabulky zastaví start a hláška vyjmenuje chybějící proměnné bez hodnot tajemství. Metrika `crm_docusign_info{environment, enabled}` na portu 9000 ukazuje, proti kterému prostředí každý pod běží.

CI pro každé overlay spustí `deploy/check-docusign.py`. Kontrola odmítne chybějící prostředí, prostředí `production` (v pilotu zakázané podle ADR-144), hostitele z jiného prostředí, tajemství v ConfigMap, zapnutý konektor bez účtu nebo tajemství a vypnutý konektor s tajemstvím `crm/docusign`.

Hostitelé: `account.docusign.com` pro userinfo produkce a regionální `base_uri` produkce (`na2`, `na3`, `eu` a další) a jediná adresa `https://demo.docusign.net` vývojových účtů jsou ověřené v dokumentaci DocuSign 21. 12. 2026 (blog pro vývojáře From the Trenches: Who are you?). Hostitel OAuth demo prostředí `account-d.docusign.com` je podle dostupných znalostí a **ověří se** s vývojovým účtem při C3.

## Nastavení pro pilot

1. V žádném overlay se nepoužije komponenta `components/docusign`. Prod během pilotu konektor nemá, dev a staging ho dostanou až s C3 [POTVRDIT, zadání C8.4].
2. Ve správci klíčů se pro prostředí pilotu nic nezakládá.
3. Admin nastaví definici právní kontroly bez fáze podpisu, viz další kapitola. Bez toho API právní kontrolu podle výchozí definice nespustí (409, definice má fázi podpisu a konektor není zapnutý).

## Definice právní kontroly bez fáze podpisu

Výchozí definice z migrace má fáze Posouzení, Podpis (`signature`) a Dokončeno. Pro pilot ji admin (oprávnění `crm:settings:admin`) nahradí novou verzí podle ADR-54. Běžící právní kontroly zůstávají na verzi platné při spuštění, proto se definice mění před prvním skutečným obchodem.

Pilotní definice je v `docs/provoz/definice/pravni-kontrola-pilot.json` a ověřuje ji test `apps/api/test/legal-review.test.ts` proti kontraktu i API:

| Fáze | Dokončení | Zamítnutí | Výsledek | Řešitel |
|---|---|---|---|---|
| Posouzení | ruční | ano | žádný | fronta role `legal` (`assignee_role`). Posoudí a posune ji kdokoli s rolí legal kromě vlastníka obchodu |
| Podpis mimo CRM | ruční | ne | žádný | fronta role `legal` (`assignee_role`), stejně jako Posouzení. Posune ji kdokoli s rolí legal kromě vlastníka obchodu |
| Dokončeno | ruční | ne | `completed` | |

Fáze Podpis mimo CRM drží bránu `legal_review` zavřenou, dokud není smlouva podepsaná. Bez ní by brána prošla hned po posouzení a obchod by šel vyhrát bez podepsané smlouvy.

Obě ruční fáze před Dokončeno mají v definici frontu výchozí role `legal` podle rozhodnutí vlastníka (ADR-174) a žádná nemá pevného řešitele (`assignee_user_id` je `null`). Definice se proto ukládá beze změny. Úkol najdou členové role legal v Ke zpracování na kartě Moje role. Vlastník obchodu fázi neposune a fronta mu úkol neukáže (ADR-97). Pilot proto potřebuje aspoň jednoho aktivního uživatele s rolí legal, přiřazenou přes Terraform s revizí druhou osobou (ADR-90). Role se v CRM projeví až prvním přihlášením uživatele s novým tokenem (ADR-165). Pokud kromě vlastníka nemá roli legal žádný aktivní uživatel, fáze je bez řešitele a pokračuje se přeřazením přes /assignee. Kdo má jinou frontu, upraví `assignee_role` fází i `resolver_roles` před uložením definice. Role fronty musí mít `crm:processes:write` i citlivé `crm:processes:queue`, jinak API definici odmítne s 422 (ADR-175).

Definice má `resolver_roles` s jedinou rolí `legal`. Řešitelem právní kontroly tak smí být jen posuzovatel smluv, a to i při spuštění s vybraným řešitelem a při přeřazení. Web obchodníky v těchto nabídkách nenabízí a API je odmítne s 422 (ADR-175).

Člen fronty má po dobu, kdy podproces čeká ve frontě jeho role, stejnou výjimku z rozsahu dat jako přidělený řešitel. Vidí detail podprocesu, obchod a posuzovanou smlouvu včetně stažení, každý přístup se audituje (ADR-92, ADR-99). Výjimka platí v obou ručních fázích, proto mají frontu legal obě. Role legal má jen `crm:processes:read`, `crm:processes:write`, citlivé `crm:processes:queue`, `crm:deals:read`, `crm:attachments:read` a `crm:users:read` a rozsah vlastních záznamů, takže mimo podproces žádný obchod nevidí. Protože práce z fronty otevírá smlouvy všech kontrol ve frontě, nový držitel role legal vyvolá alert `CrmSensitiveAccessGranted` a upozornění adminů (`docs/provoz/citliva-opravneni.md`, ADR-175). Smlouvu tak během kontroly vidí jen posuzovatelé, ne každý obchodník. Posuzovanou smlouvu stáhne posuzovatel v detailu podprocesu v části Posuzovaná smlouva, protože seznam příloh obchodu výjimku nemá. Obchod mu web ukáže jen se souhrnem, pruhem fází a podrobnostmi, bez souvisejících seznamů a akcí. Po přesunu do Dokončeno výjimka zaniká a podproces, obchod ani smlouvu už nevidí. Web mu to oznámí místo chyby (ADR-175).

Fronta role nemá konkrétního řešitele, a proto při příchodu do fáze nikdo nedostane upozornění na přidělení a po uplynutí lhůty 48 hodin u Posouzení dostanou upozornění držitelé `crm:processes:manage`, ne členové fronty (ADR-122). Lhůta se počítá od vstupu do fáze bez ohledu na řešitele.

Postup v UI: Nastavení, Definice podprocesů, Právní kontrola. Fázi Podpis odebrat, přidat Podpis mimo CRM s ručním dokončením a řešitelem fronta role Právník, u Posouzení nastavit řešitele fronta role Právník a uložit. Totéž přes API se souborem definice beze změny:

```bash
# id a verze aktuální definice
curl -s -H "Authorization: Bearer $TOKEN" "$CRM/v1/process-definitions" | jq '.items[] | select(.type=="legal_review") | {id, version}'
# nová verze podle pilotní definice
curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H "If-Match: \"$VERSION\"" -H 'Content-Type: application/json' \
  --data @docs/provoz/definice/pravni-kontrola-pilot.json "$CRM/v1/process-definitions/$ID"
```

Uložení se audituje jako `process_definition.replaced`. Pokus uložit definici s fází `signature` bez zapnutého konektoru vrátí 422.

## Definice předprodeje s rolemi řešitelů

Role legal má `crm:processes:write` kvůli právní kontrole. Výchozí definice předprodeje z migrace role řešitelů neomezuje, posuzovatel smluv by tak šel vybrat i jako řešitel předprodeje. Pro pilot ji admin před prvním skutečným obchodem uloží jako novou verzi podle `docs/provoz/definice/predprodej-pilot.json` s `resolver_roles` admin, manager a sales (ADR-175). Fáze a jejich id zůstávají jako ve výchozí definici. Pokud prostředí mezitím definici předprodeje upravilo, admin v editoru jen zaškrtne Role řešitelů a fáze nechá. Ověřuje ji test `apps/api/test/processes.test.ts`.

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$CRM/v1/process-definitions" | jq '.items[] | select(.type=="presales") | {id, version}'
curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H "If-Match: \"$VERSION\"" -H 'Content-Type: application/json' \
  --data @docs/provoz/definice/predprodej-pilot.json "$CRM/v1/process-definitions/$ID"
```

Ověření: pipeline pilotu má bránu Právní kontrola u fáze se smlouvou. Na testovacím obchodu nahrát smlouvu, spustit právní kontrolu, projít všemi fázemi a ověřit, že obchod bránou projde až po fázi Dokončeno.

## Průběh právní kontroly v pilotu

1. Obchodník nahraje smlouvu jako přílohu obchodu a spustí právní kontrolu s touto přílohou. Příloha musí být dostupná verze téhož obchodu, jinak 422. Dokud kontrola běží, posuzovanou verzi nejde archivovat.
2. Člen fronty role legal, který není vlastníkem obchodu, smlouvu posoudí. Může ji zamítnout s komentářem, nebo posunout do Podpis mimo CRM. Smlouvu vidí i mimo svůj rozsah dat přes výjimku řešitele s auditem (ADR-99).
3. Smlouva se podepíše mimo CRM. Podepsaná verze se nahraje jako nová verze téže přílohy.
4. Člen fronty role legal, který není vlastníkem obchodu, posune Podpis mimo CRM do Dokončeno. Brána `legal_review` je splněná.

Nahrání podepsané verze systém nekontroluje, je to organizační pravidlo (riziko C8.11). Novou verzi smlouvy během posouzení zatím nejde vyměnit v běžící kontrole, protože `changeProcessSubject` dodá C3. Do té doby se kontrola zruší s důvodem a spustí nová s novou verzí.

Vypnutý modul příloh (kill switch, ADR-137) spuštění právní kontroly odmítne s 409. Ostatní podprocesy běží.

## Zapnutí konektoru (C3, dev a staging)

1. Vývojový účet DocuSign v demo prostředí, aplikace s integračním klíčem a párem klíčů RSA, souhlas uživatele služby a nastavení Connect s HMAC (otevřený bod 6 v `docs/plan/plan-do-pilotu.md`).
2. Ve správci klíčů pod `crm/docusign` vlastnosti `private_key` a `connect_hmac_key`.
3. V overlay přidat komponentu `../../components/docusign` a do ConfigMap `crm-api` hodnoty `DOCUSIGN_BASE_URI`, `DOCUSIGN_ACCOUNT_ID`, `DOCUSIGN_INTEGRATION_KEY` a `DOCUSIGN_USER_ID`. Návod je v hlavičce `deploy/components/docusign/kustomization.yaml`.
4. Zdroj `docusign` v `INBOUND_SOURCES` až s ověřovačem z C3. Connect míří na `https://<host inbound>/v1/inbound/docusign`.
5. Egress na hostitele OAuth a REST API prostředí přes řešení s allowlistem podle FQDN (zadání 0.6, otevřený bod provozu). Zda DocuSign zveřejňuje rozsahy adres pro omezení na ingressu, se **ověří**.

Se zapnutým konektorem lze uložit definici s fází `signature` a podpis přes demo vyzkoušet jen na testovacích obchodech bez skutečných smluv a osobních údajů zákazníků (riziko C8.11).

## Přechod na produkční prostředí

Až po schválení přechodu integrace u DocuSign (go-live). Změna `DOCUSIGN_ENVIRONMENT` na `production` jde jen přes PR s revizí druhou osobou (ADR-126) a spolu s novým ADR, který nahradí pravidlo pilotu z ADR-144 a upraví `ALLOWED_ENVIRONMENTS` v `deploy/check-docusign.py`. Produkční účet má vlastní integrační klíč, id účtu a regionální `DOCUSIGN_BASE_URI`.
