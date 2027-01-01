-- Stropy obchodních sdělení na odběratele napříč řadami a kampaněmi (ADR-309). Brána těsně před odesláním spočítá
-- zprávy odběratele za posledních 24 hodin a 7 dní podle času převzetí k odeslání.
CREATE INDEX outgoing_subscriber_recent ON delivery.outgoing (tenant_id, subscriber_id, sending_at) WHERE purpose_key IS NOT NULL AND status IN ('sending', 'uncertain', 'sent');
