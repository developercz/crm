-- Anonymizace úkolů při výmazu osobních údajů (ADR-128). Název nese značku, čas anonymizace řídí popisek v UI.
ALTER TABLE tasks.tasks ADD COLUMN anonymized_at timestamptz;
