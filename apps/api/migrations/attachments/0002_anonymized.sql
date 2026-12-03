-- Anonymizovaná příloha (ADR-59, ADR-107). Soubor je z úložiště smazaný, metadata zůstávají bez názvu souboru.
ALTER TABLE attachments.attachments ADD COLUMN anonymized_at timestamptz;
