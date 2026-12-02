-- Přílohy ve verzích (ADR-51, ADR-106). Soubor je v úložišti S3, tady jen metadata.
CREATE SCHEMA IF NOT EXISTS attachments;

CREATE TABLE attachments.attachments (
  id uuid PRIMARY KEY,
  document_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  parent_type text NOT NULL CHECK (parent_type IN ('account', 'contact', 'deal', 'lead', 'activity')),
  parent_id uuid NOT NULL,
  filename text NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  mime text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes BETWEEN 1 AND 104857600),
  sha256 char(64) NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'available', 'rejected', 'archived')),
  source text NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'docusign')),
  storage_key text NOT NULL UNIQUE,
  uploaded_by uuid,
  upload_expires_at timestamptz,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version)
);
CREATE INDEX attachments_parent ON attachments.attachments (parent_type, parent_id);
CREATE INDEX attachments_pending ON attachments.attachments (upload_expires_at) WHERE status = 'pending';
