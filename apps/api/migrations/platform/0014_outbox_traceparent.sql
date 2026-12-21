-- Kontext stopy W3C (traceparent) požadavku nebo úlohy, která událost zapsala. Doručení události z outboxu na něj
-- odkáže (span link), takže stopu odběratele jde spojit se stopou původce (docs/provoz/observabilita-slo.md).
-- Hodnota je technický identifikátor bez osobních údajů (ADR-142) a není součástí obálky události (ADR-61).
-- Sloupec je nulovatelný, staré pody ho při rolling deploy ignorují a událost bez aktivního spanu ho nemá.
ALTER TABLE platform.outbox ADD COLUMN traceparent text
  CONSTRAINT outbox_traceparent_format CHECK (traceparent ~ '^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$');
