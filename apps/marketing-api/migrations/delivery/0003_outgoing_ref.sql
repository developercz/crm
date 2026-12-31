-- Přehled podle odkazu zprávy (například kampaň a její počty doručení, odrazů a stížností, ADR-287). Obecný index
-- podle druhu a odkazu, doručení nezná význam odkazu.
CREATE INDEX outgoing_ref ON delivery.outgoing (tenant_id, kind, ref_id) WHERE ref_id IS NOT NULL;
