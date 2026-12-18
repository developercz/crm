-- Úkoly záznamu pro jeho stránku, výmaz a sloučení. Řazení listTasks je podle due_at a id (ADR-118).
CREATE INDEX tasks_deal ON tasks.tasks (deal_id, due_at, id) WHERE deal_id IS NOT NULL;
CREATE INDEX tasks_account ON tasks.tasks (account_id, due_at, id) WHERE account_id IS NOT NULL;
CREATE INDEX tasks_lead ON tasks.tasks (lead_id, due_at, id) WHERE lead_id IS NOT NULL;
-- Rozsah dat v listTasks je OR přes assignee_id a created_by.
CREATE INDEX tasks_created_by ON tasks.tasks (created_by) WHERE created_by IS NOT NULL;
