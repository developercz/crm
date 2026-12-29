-- Prominutí potvrzení výmazu pozastaveného integračního klienta a upozornění na chybějící potvrzení (ADR-250, ADR-251).
-- Prominutí je samostatný fakt vedle stavu due, proto nové sloupce místo nové hodnoty stavu, migrace je aditivní a online.
-- Důvod je jen kód, volný text se neukládá (ADR-171). waived_by je id uživatele CRM jako v auditu.
ALTER TABLE integrations.erasure_confirmations
  ADD COLUMN waived_at timestamptz,
  ADD COLUMN waived_by uuid,
  ADD COLUMN waiver_reason text,
  -- Upozornění adminů na chybějící potvrzení po lhůtě se pošle jednou (ADR-251).
  ADD COLUMN overdue_notified_at timestamptz;

ALTER TABLE integrations.erasure_confirmations
  ADD CONSTRAINT erasure_confirmations_waiver_reason CHECK (waiver_reason IS NULL OR waiver_reason IN ('client_retired_data_destroyed', 'confirmed_outside_crm', 'no_copy_held')),
  ADD CONSTRAINT erasure_confirmations_waiver_complete CHECK ((waived_at IS NULL) = (waiver_reason IS NULL) AND (waived_at IS NULL) = (waived_by IS NULL)),
  -- Prominout jde jen čekající potvrzení. Pozdější potvrzení klienta prominutí ponechá jako historii.
  ADD CONSTRAINT erasure_confirmations_waiver_status CHECK (waived_at IS NULL OR status IN ('due', 'confirmed'));

CREATE INDEX erasure_confirmations_overdue_open ON integrations.erasure_confirmations (due_at) WHERE status = 'due' AND waived_at IS NULL;
