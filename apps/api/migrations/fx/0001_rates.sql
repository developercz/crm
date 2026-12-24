-- Kurzy ČNB (ADR-177). Konektor fx ukládá kurzovní lístky s datem vyhlášení a pro každý potvrzený kalendářní den lístek,
-- který k tomu dni platil. Den bez vyhlášení (víkend, svátek) platí poslední vyhlášený lístek. Den se potvrdí, až je
-- jisté, že ČNB pro něj nový lístek nevyhlásí, takže přepočet k datu v minulosti nikdy tiše nevezme starší lístek
-- místo chybějícího. Tabulky nejsou osobní údaje.
CREATE SCHEMA IF NOT EXISTS fx;

CREATE TABLE fx.lists (
  list_date date PRIMARY KEY,
  -- Pořadové číslo lístku v roce z denního výstupu, roční soubor ho nenese.
  number integer,
  source text NOT NULL DEFAULT 'cnb' CHECK (source = 'cnb'),
  fetched_at timestamptz NOT NULL DEFAULT now()
);

-- Kurz za množství jednotek měny v CZK, jak ho ČNB vyhlásila (například 100 JPY).
CREATE TABLE fx.rates (
  list_date date NOT NULL REFERENCES fx.lists (list_date),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$' AND currency <> 'CZK'),
  amount integer NOT NULL CHECK (amount > 0),
  rate numeric(14, 4) NOT NULL CHECK (rate > 0),
  PRIMARY KEY (list_date, currency)
);
CREATE INDEX rates_currency ON fx.rates (currency, list_date);

-- Potvrzený kalendářní den a lístek, který k němu platí.
CREATE TABLE fx.days (
  day date PRIMARY KEY,
  list_date date NOT NULL REFERENCES fx.lists (list_date),
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  CHECK (list_date <= day)
);

-- Ruční stažení nebo doplnění kurzů za období, které zadal admin. Zpracuje ho úloha fx.fetches mimo transakci požadavku.
CREATE TABLE fx.fetches (
  id uuid PRIMARY KEY,
  date_from date NOT NULL,
  date_to date NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  lists_stored integer NOT NULL DEFAULT 0,
  rates_inserted integer NOT NULL DEFAULT 0,
  rates_updated integer NOT NULL DEFAULT 0,
  days_confirmed integer NOT NULL DEFAULT 0,
  error_code text,
  requested_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  CHECK (date_from <= date_to)
);
CREATE INDEX fetches_pending ON fx.fetches (created_at) WHERE status IN ('queued', 'running');
