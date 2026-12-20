-- Technická úložiště bez osobních údajů (ADR-142), vydání 2 úkolu B6. Smí běžet až po nasazení vydání 1 do prostředí,
-- postup docs/provoz/technicka-uloziste.md.
--
-- Kontrola pořadí: řádek klíče idempotence s tělem odpovědi zapsal pod bez vydání 1 v posledních 24 hodinách, protože
-- starší klíče úklid smazal. Pak by omezení níže shodilo POST na takovém podu, proto migrace skončí chybou a nic nezmění.
-- Hook PreSync tím zastaví synchronizaci a nové pody se nespustí. Nová databáze bez dat projde.
DO $$
DECLARE
  legacy bigint;
BEGIN
  SELECT count(*) INTO legacy FROM platform.idempotency_keys WHERE response_body IS NOT NULL;
  IF legacy > 0 THEN
    RAISE EXCEPTION 'B6 vydání 2: % klíčů idempotence má tělo odpovědi z podu bez vydání 1. Dokončete nasazení vydání 1, počkejte 24 hodin a synchronizaci zopakujte (docs/provoz/technicka-uloziste.md)', legacy;
  END IF;
END
$$;

-- last_error ve starém tvaru (text výjimky ze starého relay) se vyprázdní. Typ chyby a id pokusu u takových řádků
-- nejsou, podrobnosti zůstaly jen v logu.
UPDATE platform.inbox SET last_error = NULL WHERE last_error IS NOT NULL AND last_error !~ '^[A-Za-z0-9._:-]{1,200}$';

-- Tělo odpovědi se už nikdy neukládá. Sloupec zůstává, protože DROP COLUMN pravidlo aditivních migrací zakazuje.
ALTER TABLE platform.idempotency_keys ADD CONSTRAINT idempotency_keys_no_response_body CHECK (response_body IS NULL);
-- last_error jen ve tvaru typ:kód:id pokusu nebo samotný kód, stejný výraz jako INBOX_ERROR_PATTERN v platform/errors.ts.
ALTER TABLE platform.inbox ADD CONSTRAINT inbox_last_error_code CHECK (last_error IS NULL OR last_error ~ '^[A-Za-z0-9._:-]{1,200}$');
