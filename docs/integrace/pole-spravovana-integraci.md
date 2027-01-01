# Pole spravovaná integrací

Některé údaje na kontaktu nebo leadu vlastní integrace, ne uživatelé CRM, například skóre a stav předání z Marketingu (ADR-224, ADR-230, ADR-235). Správce CRM založí vlastní pole a jako vlastníka zápisu (`owner_client_id`) určí vašeho integračního klienta.

- Novou hodnotu pole zapíše jen váš klient, běžným zápisem záznamu (`PATCH /v1/contacts/{id}` s `custom`, s `If-Match`). Uživatel CRM ani jiná integrace pole nezmění, dostanou 422 u `custom.<klíč>`.
- `GET /v1/custom-fields/schemas/{entity}` ukáže u pole `owner_client_id` a `writable: true` jen vám. `values_schema` nabízí jen pole, která smíte zapsat.
- Pole spravované integrací nemůže být povinné ani mít výchozí hodnotu. Při založení záznamu uživatelem zůstává prázdné, dokud ho nezapíšete.
- Při `412` (jiná verze záznamu) záznam dočtěte a zapište znovu. Pole vlastníte jen vy, takže nic nepřepíšete.
- Historie změn vlastních polí ukazuje váš zápis s `actor_type: client` a id klienta.
- Import, konverze leadu ani uživatelský formulář do pole nezapíšou. Po konverzi leadu zapište hodnotu na nový kontakt sami podle události `lead.converted`.
- V reportech, validačních pravidlech a automatizaci CRM se pole chová jako ostatní vlastní pole.
- Vlastní pole typu number zapisujte jako desetinné číslo v řetězci (například `"54"`), číselník kódem volby.
- Marketing zapisuje skóre a stav předání do polí `marketing_score` (number) a `marketing_status` (picklist s volbou `mql`), klíče jde změnit v Marketingu politikou `crm_score_fields`. Nový lead z předání má zdroj `marketing` (ADR-313, ADR-317).
