-- Pipeline a obchody (ADR-39 až ADR-48, ADR-54, ADR-72, ADR-87, ADR-91).
CREATE SCHEMA IF NOT EXISTS deals;

CREATE TABLE deals.pipelines (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  name_translations jsonb NOT NULL DEFAULT '{}',
  team_id uuid,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE deals.stages (
  id uuid PRIMARY KEY,
  pipeline_id uuid NOT NULL REFERENCES deals.pipelines (id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  name_translations jsonb NOT NULL DEFAULT '{}',
  probability numeric(5,4) NOT NULL CHECK (probability BETWEEN 0 AND 1),
  forecast_category text NOT NULL CHECK (forecast_category IN ('pipeline', 'best_case', 'commit', 'omitted', 'closed')),
  "order" integer NOT NULL,
  is_won boolean NOT NULL DEFAULT false,
  is_lost boolean NOT NULL DEFAULT false,
  archived boolean NOT NULL DEFAULT false,
  gates jsonb NOT NULL DEFAULT '[]',
  CHECK (NOT (is_won AND is_lost))
);
CREATE INDEX stages_pipeline ON deals.stages (pipeline_id, "order");

CREATE TABLE deals.deals (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  account_id uuid NOT NULL REFERENCES core.accounts (id),
  primary_contact_id uuid REFERENCES core.contacts (id),
  pipeline_id uuid NOT NULL REFERENCES deals.pipelines (id),
  stage_id uuid NOT NULL REFERENCES deals.stages (id),
  currency char(3) NOT NULL CHECK (currency IN ('CZK', 'EUR')),
  amount numeric(14,2) NOT NULL,
  list_amount numeric(14,2),
  probability numeric(5,4) NOT NULL,
  forecast_category text NOT NULL,
  expected_close_date date,
  closed_at date,
  owner_id uuid NOT NULL,
  actual_amount numeric(14,2),
  loss_reason_code text,
  loss_note text CHECK (loss_note IS NULL OR length(loss_note) <= 500),
  reopened_count integer NOT NULL DEFAULT 0,
  on_hold boolean NOT NULL DEFAULT false,
  on_hold_until date,
  hold_reason text,
  has_line_items boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT on_hold OR on_hold_until IS NOT NULL)
);
CREATE INDEX deals_owner ON deals.deals (owner_id);
CREATE INDEX deals_account ON deals.deals (account_id);
CREATE INDEX deals_stage ON deals.deals (stage_id);
CREATE INDEX deals_list ON deals.deals (created_at DESC, id DESC);
CREATE INDEX deals_hold_until ON deals.deals (on_hold_until) WHERE on_hold;

-- Historie obchodu s hodnotami platnými v okamžiku změny, vstup pro forecast (ADR-32, ADR-40).
CREATE TABLE deals.history (
  id bigserial PRIMARY KEY,
  deal_id uuid NOT NULL REFERENCES deals.deals (id),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid,
  change_type text NOT NULL,
  cause text NOT NULL DEFAULT 'user',
  from_stage_id uuid,
  to_stage_id uuid,
  from_status text,
  to_status text,
  currency char(3) NOT NULL,
  amount numeric(14,2) NOT NULL,
  probability numeric(5,4) NOT NULL,
  forecast_category text NOT NULL,
  on_hold boolean NOT NULL,
  on_hold_until date,
  actual_amount numeric(14,2),
  closed_at date,
  loss_reason_code text,
  from_account_id uuid,
  from_pipeline_id uuid,
  to_pipeline_id uuid,
  transient boolean NOT NULL DEFAULT false,
  reason text
);
CREATE INDEX history_deal ON deals.history (deal_id, id);
