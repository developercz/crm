-- Import balíčků konfigurace mezi prostředími (ADR-211). Balíček neobsahuje data záznamů, osobní údaje, tajemství ani uživatele,
-- proto modul nemá fázi výmazu. Historie importů se drží podle politiky config_import_retention_days.
CREATE SCHEMA IF NOT EXISTS config;

CREATE TABLE config.imports (
  id uuid PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('previewed', 'pending_approval', 'applied', 'rejected', 'withdrawn', 'expired')),
  file_name text CHECK (file_name IS NULL OR length(file_name) <= 200),
  package jsonb NOT NULL,
  package_fingerprint text NOT NULL CHECK (package_fingerprint ~ '^[0-9a-f]{64}$'),
  format_version integer NOT NULL,
  contract_version text NOT NULL,
  source_environment text,
  -- Otisk stavu cíle v okamžiku náhledu. Aplikace ho porovná se stavem cíle a jinak náhled odmítne jako zastaralý.
  target_fingerprint text NOT NULL CHECK (target_fingerprint ~ '^[0-9a-f]{64}$'),
  items jsonb NOT NULL,
  skipped jsonb NOT NULL DEFAULT '[]',
  summary jsonb NOT NULL,
  requires_approval boolean NOT NULL DEFAULT false,
  approval_reasons text[] NOT NULL DEFAULT '{}',
  overwrite text[] NOT NULL DEFAULT '{}',
  reason text CHECK (reason IS NULL OR length(reason) <= 500),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  requested_by uuid,
  requested_at timestamptz,
  expires_at timestamptz,
  decided_by uuid,
  decided_at timestamptz,
  decision_comment text CHECK (decision_comment IS NULL OR length(decision_comment) <= 2000),
  applied_by uuid,
  applied_at timestamptz,
  version integer NOT NULL DEFAULT 1
);
CREATE INDEX config_imports_created ON config.imports (created_at DESC, id DESC);
CREATE INDEX config_imports_pending ON config.imports (expires_at) WHERE status = 'pending_approval';

-- Otisk položky po posledním importu. Rozdíl mezi ním a aktuálním stavem cíle znamená změnu v cíli od posledního importu.
CREATE TABLE config.item_state (
  kind text NOT NULL,
  key text NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  -- Import, který stav zapsal. Bez cizího klíče, protože úklid historie podle politiky smaže starý import, ale stav zůstává.
  import_id uuid NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, key)
);
