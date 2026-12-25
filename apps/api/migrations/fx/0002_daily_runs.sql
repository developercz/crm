-- Běhy denního stahování kurzů a potvrzení dne bez vyhlášení podle kalendáře CZ (ADR-179). Tabulky nejsou osobní údaje.

-- Výsledek každého běhu úlohy fx.cnb_daily pro obrazovku Kurzy měn. Kód chyby je jen z uzavřeného seznamu, bez textu
-- odpovědi ČNB. Běhy starší 30 dní maže sama úloha.
CREATE TABLE fx.daily_runs (
  id uuid PRIMARY KEY,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now(),
  result text NOT NULL CHECK (result IN ('completed', 'up_to_date', 'deferred', 'failed')),
  -- Den vyhlášení nejnovějšího lístku, který běh od ČNB dostal, a počet jeho měn. Běh bez lístku má obojí null.
  rate_date date,
  currencies integer CHECK (currencies >= 0),
  lists_stored integer NOT NULL DEFAULT 0 CHECK (lists_stored >= 0),
  days_confirmed integer NOT NULL DEFAULT 0 CHECK (days_confirmed >= 0),
  error_code text CHECK (error_code IN ('unavailable', 'timeout', 'http_status', 'invalid_response', 'internal')),
  CHECK ((result = 'failed') = (error_code IS NOT NULL))
);
CREATE INDEX daily_runs_started ON fx.daily_runs (started_at);

-- Verze kalendáře CZ, podle které se den potvrdil bez vyhlášení. Null u dne potvrzeného lístkem vyhlášeným k tomu dni
-- nebo jako minulý den. Pozdější změna kalendáře potvrzený den nemění.
ALTER TABLE fx.days ADD COLUMN calendar_version integer;
