-- Nahrání jde na dočasný klíč a do trvalého klíče příloha přejde kopií při potvrzení (ADR-129).
-- Předpodepsaná URL tak nikdy nemíří na trvalý klíč a po potvrzení ani po výmazu nejde soubor přepsat ani obnovit.
ALTER TABLE attachments.attachments ADD COLUMN upload_key text;
