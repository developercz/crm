import { Kysely, PostgresDialect, type ColumnType, type Generated, type Transaction } from 'kysely'
import pg from 'pg'

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>
type Json = ColumnType<unknown, string, string>

export type Database = {
  'platform.outbox': {
    event_id: string
    type: string
    version: number
    producer: string
    aggregate_type: string
    aggregate_id: string
    aggregate_version: number
    occurred_at: Timestamp
    correlation_id: string
    causation_id: string | null
    actor: Json
    data: Json
    published_at: Timestamp | null
    lease_until: Timestamp | null
    attempts: Generated<number>
  }
  'platform.inbox': {
    handler: string
    event_id: string
    status: string
    attempts: Generated<number>
    last_error: string | null
    processed_at: Timestamp | null
  }
  'platform.idempotency_keys': {
    user_id: string
    operation_id: string
    key: string
    request_hash: string
    status_code: number | null
    response_body: Json | null
    response_headers: Json | null
    created_at: Timestamp
  }
  'platform.audit_events': {
    id: Generated<string>
    occurred_at: Timestamp
    actor_type: string
    actor_id: string | null
    action: string
    outcome: string
    entity_type: string
    entity_id: string | null
    changed_fields: string[]
    reason: string | null
    correlation_id: string | null
  }
  'platform.role_permissions': {
    role: string
    permissions: string[]
    version: number
    changed_by: string | null
    changed_at: Timestamp
  }
  'core.accounts': {
    id: string
    name: string
    ico: string | null
    dic: string | null
    erp_id: string | null
    owner_id: string
    status: string
    merged_into_id: string | null
    custom: Json
    version: number
    created_at: Timestamp
    updated_at: Timestamp
  }
  'core.contacts': {
    id: string
    account_id: string | null
    first_name: string | null
    last_name: string
    email: string | null
    phone: string | null
    owner_id: string
    master_source: string
    status: string
    merged_into_id: string | null
    anonymized_at: Timestamp | null
    erasure_pending: boolean
    custom: Json
    version: number
    created_at: Timestamp
    updated_at: Timestamp
  }
  'settings.reason_codes': {
    list: string
    code: string
    label: string
    label_translations: Json
    active: boolean
    order: number
    version: number
  }
  'leads.leads': {
    id: string
    first_name: string | null
    last_name: string
    company_name: string | null
    email: string | null
    phone: string | null
    source: string
    status: string
    owner_id: string | null
    disqualification_reason_code: string | null
    disqualification_note: string | null
    first_response_due_at: Timestamp
    merged_into_id: string | null
    anonymized_at: Timestamp | null
    erasure_pending: boolean
    converted_account_id: string | null
    converted_contact_id: string | null
    converted_deal_id: string | null
    version: number
    created_at: Timestamp
    updated_at: Timestamp
  }
  'org.assignments': {
    id: string
    user_id: string
    manager_id: string | null
    team_id: string | null
    valid_from: string
    valid_to: string | null
    reason: string | null
    created_by: string
    created_at: Timestamp
    version: number
  }
  'org.teams': {
    id: string
    name: string
    status: string
    version: number
    created_at: Timestamp
    updated_at: Timestamp
  }
}

export type Db = Kysely<Database>
export type Tx = Transaction<Database>

// Typ DATE zůstává řetězcem RRRR-MM-DD. Převod na Date by posouval den podle časového pásma.
pg.types.setTypeParser(1082, (value) => value)

export function createDb(connectionString: string): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString, max: 10 })
  return { db: new Kysely<Database>({ dialect: new PostgresDialect({ pool }) }), pool }
}
