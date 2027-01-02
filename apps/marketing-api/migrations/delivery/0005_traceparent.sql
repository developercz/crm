-- Kontext stopy W3C modulu, který zprávu zařadil do brány odesílání (ADR-323). Span odeslání na něj naváže odkazem.
ALTER TABLE delivery.outgoing ADD COLUMN traceparent text CHECK (traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$');
