-- Hledání bez ohledu na diakritiku (ADR-112). Rozšíření unaccent je od Postgresu 13 důvěryhodné,
-- založí ho vlastník databáze bez práv superuživatele.
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;
