# Mapování polí CRM na atributy odběratele

Podle ADR-224 bod 3 a ADR-265 až ADR-268. Údaje tečou jen z CRM do Marketingu.

## Předpoklady

- Klient `marketing` v registru integrací CRM má oprávnění ke čtení kontaktů a leadů. To stačí i na `GET /v1/record-fields/{entity}` a `GET /v1/custom-fields/schemas/{entity}`.
- Katalog polí načte worker po stisknutí Načíst z CRM na obrazovce Pole z CRM a pak podle politiky `crm_field_catalog_refresh_hours`. Chyba načtení je vidět jako kód (`crm_503`, `crm_401`, `crm_403`, viz `provoz.md`).

## Pravidla mapování

- Pole kontaktu nebo leadu se mapuje nejvýš jednou, atribut má z entity jeden zdroj. Stejný atribut z kontaktu i leadu má stejný typ a přednost má hodnota z kontaktu.
- Každé mapování má účel: segmenty, obsah zpráv nebo obojí.
- Osobní údaj vyžaduje výslovné potvrzení. Příznak osobního údaje standardních i vlastních polí bere Marketing z CRM (`personal` v `GET /v1/record-fields/{entity}`, kontrakt CRM v1.56, ADR-281). Pole bez příznaku a vlastní pole bez metadat jsou osobní údaj. Seznam v `crm_connector/mapping.ts` drží jen pole, která se podle minimalizace nemapují.
- Nejde mapovat e-mail, telefon, volný text (poznámka k diskvalifikaci, dlouhý text), jazyk komunikace, pole spravované Marketingem jako integrací a archivované pole.
- Strop aktivních mapování je politika `crm_field_mappings_max_active`.

## Zpětná nepůsobnost a přepočet

Nové mapování se uplatní při další změně záznamu v CRM. Archivované mapování se přestane uplatňovat a jeho hodnoty zůstanou do přepočtu.

Přepočet (Přepočítat odběratele) přečte všechny kontakty a leady v rozsahu klienta po stránkách `crm_sync_page_size`, čerpá kvótu klienta v CRM a audituje se. Běží nejvýš jeden, denní strop je `crm_attribute_recalculations_per_day`. Po vyčerpání pokusů outboxu skončí stavem failed s kódem chyby, po odstranění příčiny spusťte nový.

## Nepřevedené hodnoty

Hodnota, kterou nejde převést na typ atributu, se vynechá a atribut ji nemá. Mapování ukazuje počet záznamů s nepřevedenou hodnotou podle kódu. Hodnota se nikde neukládá ani neloguje, případ se dohledá podle id záznamu v `crm_connector.mapping_warnings` přímo v CRM. Metrika `marketing_crm_attribute_values_total` počítá převody podle výsledku a kódu.

Náhled dopadu spočítá převod nad vzorkem `crm_mapping_preview_sample_size` záznamů bez uložení, za den nejvýš `crm_mapping_previews_per_day`.
