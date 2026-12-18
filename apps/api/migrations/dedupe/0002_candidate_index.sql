-- Výmaz hledá kandidáty i podle candidate_id, unikátní index začíná record_id.
CREATE INDEX candidates_candidate ON dedupe.candidates (entity_type, candidate_id);
