-- Ze zkušebního běhu lze spustit nejvýš jeden ostrý běh (ADR-160). Souběh dvou požadavků rozhodne jedinečný index,
-- ne jen kontrola v kódu. Nepočítá se ostrý běh zrušený dřív, než začal (cancelled bez started_at), protože nic nezapsal
-- a ze zkušebního běhu lze pak spustit nový. Každý jiný ostrý běh, i zastavený, selhaný nebo zrušený za běhu, mohl zapsat
-- data a pokračuje se novým zkušebním během, který ukáže aktuální stav (docs/provoz/import-dat.md).
CREATE UNIQUE INDEX runs_one_live_per_dry ON import.runs (dry_run_id) WHERE mode = 'live' AND (status <> 'cancelled' OR started_at IS NOT NULL);
