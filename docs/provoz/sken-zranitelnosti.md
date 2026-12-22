# Sken zranitelností a integrita závislostí

Provozní postup pro sken zranitelností image a lockfilu, výjimky VEX a ověřenou instalaci pnpm. Řídí se ADR-166, ADR-167, zadáním B11 v `docs/plan/zadani/zadani-hranice-modulu-a-vymaz.md` a threat modelem (T32, O16).

## Jak to funguje

**Nástroje.** Grype (sken) a Syft (SBOM) od Anchore se stahují jako binárky z GitHub releases ve verzi ze `security/anchore-tools.txt`. Skript `security/install-anchore-tool.sh` ověří podpis souboru kontrolních součtů vydání cosignem bez klíče proti identitě workflow `release.yaml` repozitáře Anchore na hlavní větvi a pak součet SHA-256 archivu. Při neshodě nic nenainstaluje. Cizí GitHub Action pro skener se nepoužívá.

**Sken.** Skript `security/scan.sh` vytvoří Syftem SBOM a Grype ho dvakrát vyhodnotí:

| Běh | Co dělá | Blokuje |
|---|---|---|
| úplná zpráva | všechny nálezy včetně zranitelností bez opravy, s výjimkami z VEX, do tabulky, JSON a SARIF | nikdy |
| brána | `--only-fixed --fail-on high` s výjimkami z VEX | zranitelnost Critical nebo High, pro kterou existuje oprava |

Chyba nástroje, například nedostupná databáze zranitelností, se počítá jako neúspěch, nikdy jako průchod.

**Kde běží.**

| Místo | Co se skenuje | Následek nálezu |
|---|---|---|
| CI, úloha `image` | `pnpm-lock.yaml` včetně vývojových závislostí, image `crm-api:ci` a `crm-web:ci` | PR neprojde |
| release, úloha `images` | oba image podle digestu po nahrání do ghcr.io, před podpisem | image se nepodepíše, SBOM se nepřiloží a PR s digesty pro dev nevznikne |
| `security.yml`, denně v 04:17 UTC a ručně | každý rozdílný digest z `deploy/overlays/*/kustomization.yaml` a lockfile na main | issue „Denní sken zranitelností našel blokující nález“ a neúspěšný běh |

Lockfile se skenuje zvlášť, protože image webu nese závislosti jen jako sestavený bundle, ve kterém je Syft nenajde, a vývojové nástroje do image nejdou vůbec. `pnpm audit` se nepoužívá, protože by výjimky vedl mimo VEX.

**SBOM a povýšení.** Release přiloží SBOM ze Syft ve formátu SPDX k podepsanému image jako attestaci (`cosign attest --type spdxjson`). Povýšení do staging a prod ověří podpis i attestaci, takže image bez úspěšného skenu se dál nedostane. Image vydané před ADR-166 attestaci nemají a povýšit je nejde, nejdřív musí proběhnout nový release.

**Základní image.** Image webu při buildu nainstaluje bezpečnostní aktualizace Alpine (`apk upgrade`, ADR-167), nový release proto opravy distribuce převezme i bez nového základního image. Image API běží v distroless Node od Google (`gcr.io/distroless/nodejs26-debian13`, varianta nonroot) bez shellu, apt a npm (ADR-168). Opravy distribuce i Node u něj přicházejí jen novým digestem `RUNTIME_IMAGE` v `Dockerfile`. Google distroless image průběžně přestavuje, digest značky `nonroot` se zjistí přes API registru (`https://gcr.io/v2/distroless/nodejs26-debian13/manifests/nonroot`, hlavička `Docker-Content-Digest`) a zapíše do `Dockerfile` v PR. Že image nemá shell ani správce balíčků a má certifikáty CA, časová pásma a ICU s češtinou, ověřuje v CI `deploy/check-api-image.mjs`.

## Jak číst výsledek

1. Souhrn běhu v GitHub Actions má pro každý cíl oddíl „Zranitelnosti …“. Při zablokování je nahoře tabulka blokujících nálezů, pod ní rozbalovací úplná zpráva.
2. Artefakt `vulnerability-scan` obsahuje pro každý cíl:

| Soubor | Obsah |
|---|---|
| `<cíl>.blocking.txt` | jen nálezy, které bránu zablokovaly |
| `<cíl>.grype.txt` | úplná zpráva jako tabulka |
| `<cíl>.grype.json` | úplná zpráva pro další zpracování, výjimky VEX v `ignoredMatches` |
| `<cíl>.grype.sarif` | úplná zpráva ve formátu SARIF pro nástroje revize kódu |
| `<cíl>.syft.json`, `<cíl>.spdx.json` | SBOM, ze kterého sken vyšel |

3. Sloupce tabulky: `INSTALLED` je nalezená verze, `FIXED IN` verze s opravou (prázdné znamená bez opravy), `TYPE` zdroj balíčku (`deb`, `apk`, `npm`, `binary`), `EPSS` a `RISK` pravděpodobnost zneužití. Značka `(kev)` znamená zranitelnost z katalogu aktivně zneužívaných.

Stav k 22. 12. 2026 (databáze Grype z 22. 12. 2026): brána u obou image i lockfilu prošla. Image API na distroless (ADR-168) hlásí 0 Critical a 12 High bez opravy (4 různé CVE v glibc a knihovnách gcc-14, Debian je vede jako wont-fix), 17 Medium, 7 Low a 12 Negligible ve 48 nálezech. Dřívější image API na Debianu bookworm měl 4 Critical a 30 High bez opravy ve 204 nálezech, zkoušený Debian trixie 2 Critical a 62 High ve 199 nálezech. Image webu a lockfile nemají žádný nález.

## Co dělat při nálezu

Pořadí řešení je vždy aktualizace, výjimka až jako poslední možnost.

| Zdroj nálezu | Oprava |
|---|---|
| `npm` v lockfilu | aktualizovat přímou závislost nebo `overrides` v `pnpm-workspace.yaml` na verzi s opravou, `pnpm install`, PR |
| `apk` v image webu | nový release převezme opravu přes upgrade distribuce. Když oprava v repozitáři distribuce ještě není, počkat, brána ji s `--only-fixed` neblokuje |
| `deb` nebo `binary` node v image API | nový digest `RUNTIME_IMAGE` (distroless) v `Dockerfile`, u nové verze Node i `NODE_IMAGE` pro build a `NODE_VERSION` v `ci.yml` |
| `binary` nginx | nový digest základního image v `Dockerfile.web` a v `compose.yaml` |
| Grype nebo Syft | nová verze v `security/anchore-tools.txt` |

Denní nález: issue dostane komentář s odkazem na běh. Odpovědný vývojář (Dev A) připraví PR s opravou podle tabulky. Po sloučení release sestaví nový image a otevře PR s digesty pro dev. Do staging a prod jde nový digest běžným povýšením. Další úspěšný denní běh issue sám zavře.

Critical s příznakem `(kev)` v produkci se řeší jako bezpečnostní incident, ne jako běžný úkol.

## Jak přidat výjimku VEX

Výjimka je jen pro nález, který se CRM netýká, například zranitelný kód image nikdy nespustí. Nález s dostupnou opravou, kterou jen nestihneme nasadit, výjimku nedostane.

1. V `security/vex.openvex.json` přidat do `statements` prohlášení:

```json
{
  "vulnerability": { "name": "CVE-2026-12345" },
  "products": [{ "@id": "pkg:npm/tar@7.5.22" }],
  "status": "not_affected",
  "justification": "vulnerable_code_not_in_execute_path",
  "impact_statement": "Konkrétní zdůvodnění, proč se zranitelnost CRM netýká, s odkazem na tiket.",
  "timestamp": "2026-12-22T00:00:00Z",
  "crm_expires": "2027-03-31"
}
```

2. `products` je package URL balíčku přesně podle sloupce `purl` v `<cíl>.grype.json`. Grype tak výjimku použije stejně u image, SBOM i lockfilu.
3. `justification` je jedna z hodnot OpenVEX: `component_not_present`, `vulnerable_code_not_present`, `vulnerable_code_not_in_execute_path`, `vulnerable_code_cannot_be_controlled_by_adversary`, `inline_mitigations_already_exist`.
4. `crm_expires` je rozšíření projektu, Grype ho nezná. Hlídá ho `deploy/check-vex.py` v CI, release i denním skenu. Vypršelá výjimka zastaví CI a release a denní sken založí issue. Výjimka, která vyprší do 14 dnů, projde s varováním.
5. PR s výjimkou schvaluje druhá osoba. Ověření lokálně: `python3 deploy/check-vex.py`.

Výjimka se prodlužuje novým datem a aktualizovaným zdůvodněním v PR, ne smazáním a novým zápisem.

## Integrita pnpm (B11-K1)

- Verze a otisk SHA-512 tarballu pnpm jsou jen v `packageManager` v `package.json` ve tvaru `pnpm@<verze>+sha512.<hex>`.
- pnpm 12 je obal nad nativní binárkou z balíčku `@pnpm/exe.<platforma>`. Integritu obalu i nativních balíčků připíná pnpm sám v úvodním dokumentu `pnpm-lock.yaml` (`packageManagerDependencies`).
- CI i oba Dockerfile instalují pnpm jen skriptem `tools/ci/install-pnpm.sh`. Skript ověří otisk obalu proti `packageManager` i lockfilu, otisk nativního balíčku proti lockfilu, odmítne obal s jinými než nativními závislostmi a nativní balíček se závislostmi nebo skripty a nespustí žádný skript balíčku. Skript je pro Linux v CI a image, lokálně se pnpm instaluje dál podle `docs/provoz/lokalni-prostredi.md`.
- Testy skriptu bez sítě jsou v `deploy/test_install_pnpm.py`.
- Instalace závislostí běží s `--frozen-lockfile` a s nastavením v `pnpm-workspace.yaml`: `strictDepBuilds` a prázdné `allowBuilds` (žádný skript závislosti se nespustí bez povolení jménem), `minimumReleaseAge: 1440`, `blockExoticSubdeps`, `trustPolicy: no-downgrade`, `trustLockfile: false` a `verifyStoreIntegrity`. Kromě `trustPolicy` jde o výchozí hodnoty pnpm 12, zapsané výslovně kvůli budoucím změnám výchozích hodnot.

**Změna verze pnpm.** `pnpm self-update <verze>` nebo ruční úprava `packageManager`, pak `pnpm install` zapíše integritu do lockfilu. Otisk do `packageManager` se získá z `npm view pnpm@<verze> dist.integrity` (base64 převést na hex) a ověří nezávislým stažením `npm pack pnpm@<verze>` a `sha512sum`. Shodu hlídá test `test_skutecny_pin_v_repozitari_souhlasi_s_lockfilem`. Otisk v PR kontroluje druhá osoba.

## Předpoklady mimo repozitář

- Workflow `security.yml` potřebuje oprávnění tokenu `issues: write` a `packages: read`. Nastavení repozitáře musí dovolit workflow zapisovat do issues (Settings, Actions, Workflow permissions nebo oprávnění v souboru workflow, které tu jsou uvedená výslovně).
- Podpis a attestace jsou bez klíče přes OIDC GitHubu (ADR-117). Žádný klíč cosign ani tajemství se nezakládá.
- Runner potřebuje přístup na `github.com` (vydání Anchore), `grype.anchore.io` (databáze), Sigstore (Fulcio, Rekor, TUF) a `registry.npmjs.org`.
