-- Aktivity. Předmět a úryvek jsou osobní údaje, modul je ve fázi výmazu před vlastníkem subjektu (ADR-27, ADR-67).
CREATE SCHEMA IF NOT EXISTS activities;

CREATE TABLE activities.activities (
  id uuid PRIMARY KEY,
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
  UNIQUE (source_system, external_id)
);
CREATE INDEX activities_account ON activities.activities (account_id, occurred_at DESC);
CREATE INDEX activities_contact ON activities.activities (contact_id, occurred_at DESC);
CREATE INDEX activities_deal ON activities.activities (deal_id, occurred_at DESC);
CREATE INDEX activities_lead ON activities.activities (lead_id, occurred_at DESC);
CREATE INDEX activities_actor ON activities.activities (actor_id, occurred_at DESC);
