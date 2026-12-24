-- Kalendář lhůt podprocesu (ADR-178). Snapshot kalendáře a pásma subjektu rodiče zachycený při spuštění, když politika
-- process_sla_time_basis ve snapshotu politik není elapsed. Podproces podle něj počítá lhůty všech fází až do konce,
-- takže změna kalendáře nepůsobí zpětně (ADR-62, ADR-74). Null znamená lhůty ve skutečném čase.
ALTER TABLE processes.instances ADD COLUMN deadline_calendar jsonb;
