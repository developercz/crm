-- Čítač verze nastavení pro zneplatnění cache oprávnění, politik a flagů ve všech podech (ADR-136).
-- Jediný řádek s id 1. Zvyšuje ho jen funkce platformy settingsChanged v transakci změny, která zároveň pošle pg_notify.
CREATE TABLE platform.settings_version (
  id smallint PRIMARY KEY CHECK (id = 1),
  version bigint NOT NULL DEFAULT 0,
  changed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO platform.settings_version (id) VALUES (1);
