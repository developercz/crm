-- Přestavba aktivit na tabulku partitionovanou po kalendářních měsících podle occurred_at (ADR-140, ADR-145).
-- Jediná výjimka z pravidla aditivních migrací. migrate.ts ji povolí jen pro tento soubor s pevným kontrolním součtem.
-- Podmínka výjimky je součástí souboru, takže ji nejde oddělit od přestavby: bez značky prostředí se nespustí
-- a v produkci jen nad prázdnou tabulkou. Celý soubor běží v jedné transakci, při chybě se nic nezmění.

-- 1. Výhradní zámek a podmínka výjimky.
LOCK TABLE activities.activities IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  env text;
BEGIN
  SELECT kind INTO env FROM platform.database_environment WHERE id = 1;
  IF env IS NULL THEN
    RAISE EXCEPTION 'Databáze nemá značku prostředí, přestavba aktivit podle ADR-140 se nespustí';
  END IF;
  IF env = 'prod' AND EXISTS (SELECT 1 FROM activities.activities) THEN
    RAISE EXCEPTION 'Produkční databáze má aktivity. Přestavba podle ADR-140 je povolená jen bez produkčních dat, převod vyžaduje nový ADR';
  END IF;
END
$$;

-- 2. Stará tabulka dostane dočasný název a uvolní názvy primárního klíče, unikátního omezení a indexů. Data zůstávají.
ALTER TABLE activities.activities RENAME TO activities_legacy;
ALTER TABLE activities.activities_legacy DROP CONSTRAINT activities_pkey;
ALTER TABLE activities.activities_legacy DROP CONSTRAINT activities_source_system_external_id_key;
DROP INDEX activities.activities_account;
DROP INDEX activities.activities_contact;
DROP INDEX activities.activities_deal;
DROP INDEX activities.activities_lead;
DROP INDEX activities.activities_actor;

-- 3. Nadřazená tabulka se stejným názvem, sloupci a omezeními. Primární klíč musí obsahovat klíč partition.
-- Unikátnost id napříč partition drží aplikace náhodným UUID.
CREATE TABLE activities.activities (
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('call', 'email', 'meeting', 'note', 'order_status')),
  occurred_at timestamptz NOT NULL,
  subject text CHECK (subject IS NULL OR length(subject) <= 300),
  body_snippet text CHECK (body_snippet IS NULL OR length(body_snippet) <= 1000),
  account_id uuid,
  contact_id uuid,
  deal_id uuid,
  lead_id uuid,
  actor_id uuid NOT NULL,
  source_system text NOT NULL CHECK (source_system IN ('crm', 'mail_m365', 'mail_gmail', 'telephony', 'eshop')),
  external_id text,
  duration_seconds integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);

-- Indexy odkazů a autora končí id, aby odpovídaly řazení occurred_at DESC, id DESC v listActivities.
CREATE INDEX activities_account ON activities.activities (account_id, occurred_at DESC, id DESC);
CREATE INDEX activities_contact ON activities.activities (contact_id, occurred_at DESC, id DESC);
CREATE INDEX activities_deal ON activities.activities (deal_id, occurred_at DESC, id DESC);
CREATE INDEX activities_lead ON activities.activities (lead_id, occurred_at DESC, id DESC);
CREATE INDEX activities_actor ON activities.activities (actor_id, occurred_at DESC, id DESC);

-- Výchozí partition je jen pojistka, aby zápis nikdy neselhal. Úloha activities.partitions z ní řádky přesouvá.
CREATE TABLE activities.activities_default PARTITION OF activities.activities DEFAULT;

-- 4. Klíče konektorů drží unikátnost zdroje a externího id, kterou partitionovaná tabulka držet nemůže.
-- Cizí klíč do aktivit nevzniká, jediné místo zápisu je recordSourceActivity v modulu activities.
CREATE TABLE activities.connector_keys (
  source_system text NOT NULL CHECK (source_system IN ('crm', 'mail_m365', 'mail_gmail', 'telephony', 'eshop')),
  external_id text NOT NULL,
  activity_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_system, external_id)
);

-- 5. Zakládání měsíčních partition. Funkce běží s právy vlastníka schématu, protože role API nesmí měnit schéma (ADR-131).
-- Vstupem je jen rozsah měsíců, název a hranice počítá funkce, takže role API nezaloží nic jiného.
-- Hranice jsou v UTC s explicitním posunem. Partition je fyzické uložení, ne obchodní den.
CREATE FUNCTION activities.ensure_partitions(first_month date, last_month date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
SET timezone = 'UTC'
AS $fn$
DECLARE
  m date;
  part text;
  lower_bound timestamptz;
  upper_bound timestamptz;
  created integer := 0;
BEGIN
  IF first_month IS NULL OR last_month IS NULL THEN
    RAISE EXCEPTION 'Rozsah partition aktivit musí mít první i poslední měsíc' USING ERRCODE = '22023';
  END IF;
  first_month := date_trunc('month', first_month)::date;
  last_month := date_trunc('month', last_month)::date;
  IF last_month < first_month THEN
    RAISE EXCEPTION 'Rozsah partition aktivit je obrácený' USING ERRCODE = '22023';
  END IF;
  IF last_month > (first_month + interval '120 months')::date THEN
    RAISE EXCEPTION 'Rozsah partition aktivit je delší než 120 měsíců' USING ERRCODE = '22023';
  END IF;
  -- Úloha plánovače, import a migrace nesmí zakládat souběžně.
  PERFORM pg_advisory_xact_lock(815200140);
  m := first_month;
  WHILE m <= last_month LOOP
    part := 'activities_' || to_char(m, 'YYYY_MM');
    IF NOT EXISTS (
      SELECT 1 FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = 'activities.activities'::regclass AND c.relname = part
    ) THEN
      lower_bound := m::timestamp AT TIME ZONE 'UTC';
      upper_bound := (m + interval '1 month')::timestamp AT TIME ZONE 'UTC';
      EXECUTE format('CREATE TABLE activities.%I (LIKE activities.activities INCLUDING DEFAULTS INCLUDING CONSTRAINTS)', part);
      -- Řádky měsíce z výchozí partition se přesunou, jinak by Postgres připojení odmítl.
      EXECUTE format(
        'WITH moved AS (DELETE FROM activities.activities_default WHERE occurred_at >= %L AND occurred_at < %L RETURNING *) INSERT INTO activities.%I SELECT * FROM moved',
        lower_bound, upper_bound, part);
      -- Připojení drží na nadřazené tabulce jen SHARE UPDATE EXCLUSIVE, čtení a zápis aktivit neblokuje.
      EXECUTE format('ALTER TABLE activities.activities ATTACH PARTITION activities.%I FOR VALUES FROM (%L) TO (%L)', part, lower_bound, upper_bound);
      created := created + 1;
    END IF;
    m := (m + interval '1 month')::date;
  END LOOP;
  RETURN created;
END
$fn$;

-- Stav pro metriky: chybějící partition v okně aktuálního a tří následujících měsíců (ADR-145)
-- a řádky ve výchozí partition, shora omezené, aby čtení metriky nečetlo celou partition.
CREATE FUNCTION activities.partition_status(OUT missing integer, OUT default_rows integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET timezone = 'UTC'
AS $fn$
  SELECT
    (SELECT count(*)::integer
       FROM generate_series(date_trunc('month', now()), date_trunc('month', now()) + interval '3 months', interval '1 month') AS g(m)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = 'activities.activities'::regclass AND c.relname = 'activities_' || to_char(g.m, 'YYYY_MM'))),
    (SELECT count(*)::integer FROM (SELECT 1 FROM activities.activities_default LIMIT 10000) AS d)
$fn$;

-- EXECUTE jen vlastník a role API, tu přidá grantRuntime.
REVOKE EXECUTE ON FUNCTION activities.ensure_partitions(date, date) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION activities.partition_status() FROM PUBLIC;

-- 6. Partition pro měsíce starých dat a pro aktuální a tři následující měsíce, převod řádků beze změny včetně id
-- a created_at, klíče konektorů pro řádky s external_id a porovnání počtů.
DO $$
DECLARE
  m date;
  this_month date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
  legacy_rows bigint;
  legacy_keys bigint;
  new_rows bigint;
  new_keys bigint;
  env text;
BEGIN
  FOR m IN SELECT DISTINCT date_trunc('month', occurred_at AT TIME ZONE 'UTC')::date FROM activities.activities_legacy LOOP
    PERFORM activities.ensure_partitions(m, m);
  END LOOP;
  PERFORM activities.ensure_partitions(this_month, (this_month + interval '3 months')::date);

  INSERT INTO activities.activities (id, kind, occurred_at, subject, body_snippet, account_id, contact_id, deal_id, lead_id, actor_id, source_system, external_id, duration_seconds, created_at)
  SELECT id, kind, occurred_at, subject, body_snippet, account_id, contact_id, deal_id, lead_id, actor_id, source_system, external_id, duration_seconds, created_at
  FROM activities.activities_legacy;

  INSERT INTO activities.connector_keys (source_system, external_id, activity_id, occurred_at, created_at)
  SELECT source_system, external_id, id, occurred_at, created_at
  FROM activities.activities_legacy
  WHERE external_id IS NOT NULL;

  SELECT count(*), count(external_id) INTO legacy_rows, legacy_keys FROM activities.activities_legacy;
  SELECT count(*) INTO new_rows FROM activities.activities;
  SELECT count(*) INTO new_keys FROM activities.connector_keys;
  IF new_rows <> legacy_rows OR new_keys <> legacy_keys THEN
    RAISE EXCEPTION 'Převod aktivit nesedí: aktivit % proti %, klíčů % proti %', new_rows, legacy_rows, new_keys, legacy_keys;
  END IF;
  SELECT kind INTO env FROM platform.database_environment WHERE id = 1;
  RAISE NOTICE 'přestavba aktivit podle ADR-140 v prostředí %: převedeno % aktivit a % klíčů konektorů', env, new_rows, new_keys;
END
$$;

-- 7. Stará tabulka se odebere.
DROP TABLE activities.activities_legacy;
