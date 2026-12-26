# Schémata Kubernetes pro kontrolu manifestů v CI

Stav k 26. 12. 2026. Popis pro provoz a vývojáře.

## Proč

Úloha `deploy` v `.github/workflows/ci.yml` vyrenderuje každé overlay a komponentu (ADR-60) a ověří manifesty nástrojem kubeconform. Dřív kubeconform stahoval JSON schémata Kubernetes a CRD za běhu z raw.githubusercontent.com. Při výpadku GitHubu 26. 12. 2026 úloha spadla, aniž by se v manifestech cokoli změnilo. Kontrola teď běží bez sítě (`docker run --network none`) jen nad schématy připnutými v repozitáři.

## Co je v repozitáři

- `deploy/schemas/kubernetes/v1.34.0-standalone-strict/` schémata vestavěných druhů pro verzi Kubernetes, kterou CI kontroluje (`-kubernetes-version 1.34.0`), ve variantě standalone strict z repozitáře yannh/kubernetes-json-schema. Varianta strict odmítne neznámé pole, stejně jako přepínač `-strict`.
- `deploy/schemas/crd/` schémata CRD z repozitáře datreeio/CRDs-catalog: ExternalSecret (`external-secrets.io/v1`), PrometheusRule a PodMonitor (`monitoring.coreos.com/v1`).
- `deploy/schemas/SCHEMAS.json` připnuté commity obou zdrojů, seznam druhů a u každého souboru zdrojovou adresu s commitem a otisk SHA-256.
- `deploy/update-schemas.py` jediný postup, jak schémata změnit.
- `deploy/test_schemas.py` test v úloze `deploy`: kubeconform v CI běží bez sítě jen nad `/schemas`, bez `-schema-location default`, bez adresy http a bez `-ignore-missing-schemas`, soubory odpovídají otiskům a připnutému commitu, verze Kubernetes v CI odpovídá složce schémat a každý druh prostředku z `deploy/base`, `deploy/components` a `deploy/overlays` (včetně ConfigMap z generátoru) má schéma.

Druh, pro který schéma chybí, kubeconform odmítne. Nový druh prostředku proto bez doplnění schématu neprojde CI ani testem.

## Postup aktualizace

Aktualizace je potřeba při přechodu clusteru na novou verzi Kubernetes, při novém druhu prostředku v manifestech nebo při nové verzi CRD v clusteru (například nová verze API External Secrets Operator).

1. V `deploy/schemas/SCHEMAS.json` upravit podle potřeby:
   - `kubernetes.version` na verzi clusteru (například `v1.35.0`) a stejnou hodnotu bez `v` v `-kubernetes-version` v obou voláních kubeconform v `.github/workflows/ci.yml`,
   - `kubernetes.kinds` o nový druh ve tvaru názvu souboru (`<druh>-<skupina>-<verze>`, u jádra `<druh>-<verze>`, například `cronjob-batch-v1`),
   - `crds.files` o nové CRD ve tvaru `<skupina>/<druh>_<verze>.json`,
   - `kubernetes.commit` a `crds.commit` na nový commit zdroje. Commit zjistit příkazem `git ls-remote https://github.com/yannh/kubernetes-json-schema HEAD`, respektive `https://github.com/datreeio/CRDs-catalog HEAD`. Vždy celý otisk commitu, nikdy název větve.
2. Spustit `python deploy/update-schemas.py`. Skript stáhne soubory pro připnutý commit, ověří, že jde o JSON, smaže schémata, která v seznamu nejsou, a zapíše otisky SHA-256 do `SCHEMAS.json`.
3. Spustit `python -m unittest discover -s deploy -p 'test_*.py'` a lokálně kubeconform nad vyrenderovanými overlay (příkaz jako v CI, s `-v "$PWD/deploy/schemas":/schemas:ro` a `--network none`).
4. Změnu souborů a `SCHEMAS.json` poslat v PR. Revize druhou osobou porovná změnu commitů a seznamu se změnou clusteru. Schéma CRD má odpovídat verzi operátoru, která v clusteru běží. Pokud se liší, převzít schéma z CRD clusteru (`kubectl get crd <název> -o json`) a převést ho stejně jako katalog datreeio, nebo počkat na aktualizaci katalogu.

Skript potřebuje síť, CI ne. Aktualizace tedy nikdy neproběhne sama během kontroly a výpadek zdroje ji jen odloží.

## Co zůstává závislé na síti

Image kustomize, kubeconform a Promethea se v CI stahují z registrů (registry.k8s.io, ghcr.io, docker.io), připnuté digestem. Výpadek registru úlohu zastaví dál. Řešení je mimo tuto opravu (například zrcadlo image v registru organizace) a patří do backlogu provozu.
