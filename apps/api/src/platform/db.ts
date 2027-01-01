import { Kysely, PostgresDialect, type ColumnType, type Generated, type Transaction } from 'kysely'
import pg from 'pg'
import { instrumentPgClient } from './tracing.js'

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>
type Json = ColumnType<unknown, string, string>
// numeric se čte jako řetězec, aby se neztratila přesnost.
type Num = ColumnType<string, string | number, string | number>
// Původ záznamu převedeného importem (ADR-143). Při běžném zápisu se nevyplňuje.
type OriginColumn = ColumnType<string | null, string | null | undefined, string | null>
type Origin = { origin_system: OriginColumn; origin_object: OriginColumn; origin_id: OriginColumn }
// Hodnoty vlastních polí (ADR-197). Výchozí hodnota v databázi je {}, zapisuje se jen hodnota ověřená podle metadat.
type CustomColumn = ColumnType<unknown, string | undefined, string>

export type Database = {
  'inbound.events': {
    id: string
    source: string
    operation_id: string
    received_at: Timestamp
    body_hash: string
    sender_event_id: string | null
    extract: Json
    processed_at: Timestamp | null
    result: string | null
  }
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
    redelivery_handlers: ColumnType<string[] | null, string[] | null | undefined, string[] | null>
    // Kontext stopy původce události pro odkaz ze spanu doručení. Neposílá se odběratelům.
    traceparent: ColumnType<string | null, string | null | undefined, string | null>
  }
  'platform.inbox': {
    handler: string
    event_id: string
    status: string
    attempts: Generated<number>
    last_error: string | null
    processed_at: Timestamp | null
    closed_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>
    close_cause: ColumnType<string | null, string | null | undefined, string | null>
  }
  'platform.idempotency_keys': {
    user_id: string
    operation_id: string
    key: string
    request_hash: string
    status_code: number | null
    // Jen řádky starých podů před vydáním 1 úkolu B6. Nový kód tělo nezapisuje (ADR-142).
    response_body: Json | null
    response_headers: Json | null
    resource_id: ColumnType<string | null, string | null | undefined, string | null>
    result_ids: ColumnType<unknown, string | null | undefined, string | null>
    problem_type: ColumnType<string | null, string | null | undefined, string | null>
    problem_key: ColumnType<string | null, string | null | undefined, string | null>
    problem_args: ColumnType<unknown, string | null | undefined, string | null>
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
  'platform.users': {
    id: string
    display_name: string
    email: string | null
    roles: string[]
    sensitive_permissions: string[]
    sensitive_grants: ColumnType<string, number | string | undefined, number | string>
    active: boolean
    version: number
    first_seen_at: Timestamp
    last_seen_at: Timestamp
    status_checked_at: Timestamp | null
    deactivated_at: Timestamp | null
    deactivation_cause: ColumnType<'disabled' | 'deleted' | null, 'disabled' | 'deleted' | null | undefined, 'disabled' | 'deleted' | null>
  }
  'platform.quota_daily_usage': {
    quota_key: string
    subject: string
    day: string
    count: string
    limited_at: Timestamp | null
    updated_at: Generated<Timestamp>
  }
  'platform.job_leases': {
    name: string
    holder: string
    lease_until: Timestamp
    acquired_at: Timestamp
  }
  'platform.settings_version': {
    id: number
    version: string
    changed_at: Timestamp
  }
  'platform.custom_fields': {
    id: string
    entity: string
    key: string
    type: string
    label: string
    label_translations: Json
    help_text: string | null
    help_text_translations: Json
    required: boolean
    default_value: ColumnType<unknown, string | null, string | null>
    personal: boolean
    status: string
    position: number
    options: Json
    max_length: number | null
    scale: number | null
    ref_entity: string | null
    // Integrační klient, který jako jediný zapisuje hodnotu pole (ADR-235).
    owner_client_id: Generated<string | null>
    version: number
    created_by: string
    created_at: Timestamp
    changed_by: string | null
    changed_at: Timestamp | null
  }
  'platform.validation_rules': {
    id: string
    entity: string
    name: string
    description: string | null
    active: boolean
    operations: ColumnType<string[], string[], string[]>
    condition: Json
    error_field: string
    message: string
    message_translations: Json
    version: number
    created_by: string
    created_at: Timestamp
    changed_by: string | null
    changed_at: Timestamp | null
    config_key: string | null
  }
  'platform.custom_value_history': {
    id: Generated<string>
    entity: string
    record_id: string
    field_key: string
    old_value: Json | null
    new_value: Json | null
    source: string
    actor_type: Generated<string>
    actor_id: string | null
    changed_at: ColumnType<Date, Date | undefined, never>
    anonymized_at: ColumnType<Date | null, Date | null, Date | null>
  }
  'platform.lead_conversion_mapping': {
    id: number
    items: Json
    version: number
    changed_by: string | null
    changed_at: Timestamp | null
  }
  'platform.anonymization_runs': {
    id: string
    finished_at: Timestamp
    status: 'verified'
    tables: number
    columns: number
    rows: number
    violations: Json
  }
  'platform.feature_flags': {
    key: string
    enabled: boolean
    version: number
    changed_by: string | null
    changed_at: Timestamp | null
  }
  'platform.role_permissions': {
    role: string
    permissions: string[]
    version: number
    changed_by: string | null
    changed_at: Timestamp
  }
  'core.legal_entities': {
    id: string
    name: string
    country: string
    currency: string
    default_locale: string
    time_zone: string
    is_default: boolean
    status: string
    version: number
    created_at: Timestamp
    updated_at: Timestamp
    calendar_id: Generated<string>
  }
  'core.work_calendars': {
    id: string
    code: string
    name: string
    name_translations: Json
    country: string | null
    region: string | null
    extends_id: string | null
    weekdays: number[]
    work_start: string
    work_end: string
    holidays: Json
    status: string
    version: number
    changed_by: string | null
    created_at: Timestamp
    updated_at: Timestamp
  }
  'core.accounts': {
    id: string
    name: string
    ico: string | null
    dic: string | null
    erp_id: string | null
    // Právní subjekt (ADR-176). Povinný při zápisu, výchozí hodnota v databázi slouží jen podům staré verze při rolling deploy.
    legal_entity_id: string
    owner_id: string
    status: string
    merged_into_id: string | null
    custom: Json
    version: number
    created_at: Timestamp
    updated_at: Timestamp
  } & Origin
  'core.contacts': {
    id: string
    account_id: string | null
    first_name: string | null
    last_name: string
    email: string | null
    phone: string | null
    // Právní subjekt (ADR-176). Povinný při zápisu, výchozí hodnota v databázi slouží jen podům staré verze při rolling deploy.
    legal_entity_id: string
    owner_id: string
    master_source: string
    status: string
    merged_into_id: string | null
    anonymized_at: Timestamp | null
    erasure_pending: boolean
    // Preferovaný jazyk komunikace, kód BCP 47 (ADR-238).
    preferred_locale: Generated<string | null>
    custom: Json
    version: number
    created_at: Timestamp
    updated_at: Timestamp
  } & Origin
  'settings.reason_codes': {
    list: string
    code: string
    label: string
    label_translations: Json
    active: boolean
    order: number
    version: number
    changed_by: string | null
    changed_at: Timestamp | null
  }
  'settings.page_layouts': {
    id: string
    entity: string
    name: string
    status: string
    is_default: boolean
    roles: ColumnType<string[], string[], string[]>
    priority: number
    sections: Json
    version: number
    created_by: string
    created_at: Timestamp
    changed_by: string | null
    changed_at: Timestamp | null
    config_key: string | null
  }
  'settings.page_layout_roles': {
    entity: string
    role: string
    layout_id: string
  }
  'settings.policies': {
    id: number
    values: Json
    version: number
    changed_by: string | null
    changed_at: Timestamp | null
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
    // Právní subjekt (ADR-176). Povinný při zápisu, výchozí hodnota v databázi slouží jen podům staré verze při rolling deploy.
    legal_entity_id: string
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
    // Preferovaný jazyk komunikace, kód BCP 47 (ADR-238).
    preferred_locale: Generated<string | null>
    custom: CustomColumn
    version: number
    created_at: Timestamp
    updated_at: Timestamp
  } & Origin
  'deals.pipelines': {
    id: string
    name: string
    name_translations: Json
    team_id: string | null
    version: number
    created_at: Timestamp
    updated_at: Timestamp
    changed_by: string | null
    changed_at: Timestamp | null
    config_key: string | null
  }
  'deals.stages': {
    id: string
    pipeline_id: string
    name: string
    name_translations: Json
    probability: Num
    forecast_category: string
    order: number
    is_won: boolean
    is_lost: boolean
    archived: boolean
    gates: Json
    config_key: string | null
  }
  'deals.deals': {
    id: string
    name: string
    account_id: string
    primary_contact_id: string | null
    pipeline_id: string
    stage_id: string
    currency: string
    amount: Num
    list_amount: Num | null
    probability: Num
    forecast_category: string
    expected_close_date: string | null
    closed_at: string | null
    // Právní subjekt (ADR-176). Povinný při zápisu, výchozí hodnota v databázi slouží jen podům staré verze při rolling deploy.
    legal_entity_id: string
    owner_id: string
    actual_amount: Num | null
    loss_reason_code: string | null
    loss_note: string | null
    reopened_count: number
    on_hold: boolean
    on_hold_until: string | null
    hold_reason: string | null
    has_line_items: boolean
    custom: CustomColumn
    version: number
    created_at: Timestamp
    updated_at: Timestamp
  } & Origin
  'deals.history': {
    id: Generated<string>
    deal_id: string
    occurred_at: Timestamp
    actor_id: string | null
    change_type: string
    cause: string
    from_stage_id: string | null
    to_stage_id: string | null
    from_status: string | null
    to_status: string | null
    currency: string
    amount: Num
    probability: Num
    forecast_category: string
    on_hold: boolean
    on_hold_until: string | null
    actual_amount: Num | null
    closed_at: string | null
    loss_reason_code: string | null
    from_account_id: string | null
    from_pipeline_id: string | null
    to_pipeline_id: string | null
    transient: boolean
    reason: string | null
  }
  'processes.definitions': {
    id: string
    type: string
    name: string
    name_translations: Json
    attachable_to: string[]
    resolver_roles: Generated<string[]>
    stages: Json
    version: number
    updated_at: Timestamp
    changed_by: string | null
    changed_at: Timestamp | null
  }
  'processes.definition_versions': {
    definition_id: string
    version: number
    name: string
    attachable_to: string[]
    resolver_roles: Generated<string[]>
    stages: Json
    created_at: Timestamp
  }
  'processes.instances': {
    id: string
    definition_id: string
    definition_version: number
    type: string
    parent_type: string
    parent_id: string
    transferred_from_lead_id: string | null
    subject_attachment_id: string | null
    policy_snapshot: Json
    // Snapshot kalendáře lhůt (ADR-178), null pro lhůty ve skutečném čase.
    deadline_calendar: Json | null
    stage_id: string
    status: string
    assignee_id: string | null
    assignee_role: string | null
    unassigned: boolean
    requested_by: string
    due_at: Timestamp | null
    started_at: Timestamp
    finished_at: Timestamp | null
    version: number
    approval_snapshot: Json | null
    approval_rules: Json | null
    required_level: number | null
    sla_breached_at: Timestamp | null
  }
  'processes.discount_rules': {
    id: string
    level: number
    combine: string
    min_discount_percent: Num | null
    min_discount_amounts: Json | null
    max_margin_percent: Num | null
    approver: Json
    sla_hours: number | null
    active: boolean
    version: number
    updated_at: Timestamp
    changed_by: string | null
    changed_at: Timestamp | null
    config_key: string | null
  }
  'processes.approval_steps': {
    process_id: string
    level: number
    approver_kind: string
    manager_level: number | null
    approver_role: string | null
    approver_id: string | null
    assignment_cause: string | null
    unassigned: boolean
    triggered_by: string[]
    sla_hours: number | null
    assigned_at: Timestamp | null
    due_at: Timestamp | null
    decision: string
    decided_by: string | null
    decided_at: Timestamp | null
    comment: string | null
  }
  'processes.history': {
    id: Generated<string>
    process_id: string
    occurred_at: Timestamp
    actor_id: string | null
    change_type: string
    from_stage_id: string | null
    to_stage_id: string | null
    assignee_id: string | null
    assignment_cause: string | null
    attachment_id: string | null
    level: number | null
    decision: string | null
    envelope_status: string | null
    from_parent: Json | null
    comment: string | null
  }
  'tasks.tasks': {
    id: string
    title: string
    due_at: Timestamp
    status: string
    assignee_id: string
    deal_id: string | null
    account_id: string | null
    lead_id: string | null
    contact_id: string | null
    created_by: string | null
    source_ref: string | null
    anonymized_at: Timestamp | null
    version: number
    created_at: Timestamp
    updated_at: Timestamp
  } & Origin
  'access.role_permission_changes': {
    id: string
    role: string
    added: string[]
    removed: string[]
    reason: string
    status: string
    requested_by: string
    requested_at: Timestamp
    expires_at: Timestamp
    decided_by: string | null
    decided_at: Timestamp | null
    decision_comment: string | null
    version: number
  }
  'activities.activities': {
    id: string
    kind: string
    occurred_at: Timestamp
    subject: string | null
    body_snippet: string | null
    account_id: string | null
    contact_id: string | null
    deal_id: string | null
    lead_id: string | null
    actor_id: string
    source_system: string
    external_id: string | null
    duration_seconds: number | null
    direction: Generated<string | null>
    created_at: Timestamp
  } & Origin
  'import.mappings': {
    source: string
    version: number
    document: Json
    changed_by: string | null
    changed_at: Timestamp
  }
  'fx.lists': {
    list_date: string
    number: number | null
    source: Generated<string>
    fetched_at: Timestamp
  }
  'fx.rates': {
    list_date: string
    currency: string
    amount: number
    rate: string
  }
  'fx.days': {
    day: string
    list_date: string
    confirmed_at: Timestamp
    calendar_version: number | null
  }
  'fx.daily_runs': {
    id: string
    started_at: ColumnType<Date, Date | string, Date | string>
    finished_at: Timestamp
    result: string
    rate_date: string | null
    currencies: number | null
    lists_stored: Generated<number>
    days_confirmed: Generated<number>
    error_code: string | null
  }
  'fx.fetches': {
    id: string
    date_from: string
    date_to: string
    status: string
    lists_stored: Generated<number>
    rates_inserted: Generated<number>
    rates_updated: Generated<number>
    days_confirmed: Generated<number>
    error_code: string | null
    requested_by: string
    created_at: Timestamp
    finished_at: Timestamp | null
    version: Generated<number>
  }
  'import.runs': {
    id: string
    source: string
    mode: string
    status: string
    stop_reason: string | null
    error_code: string | null
    scope: Json
    mapping: Json
    mapping_version: number
    dry_run_id: string | null
    source_account_id: string | null
    default_owner_id: string | null
    default_phone_prefix: string
    current_object: string | null
    cursor: string | null
    counts: Json
    issue_count: Generated<number>
    failures: Generated<number>
    rule_violations: ColumnType<unknown, string | undefined, string>
    created_by: string
    created_at: Timestamp
    started_at: Timestamp | null
    finished_at: Timestamp | null
    version: Generated<number>
  }
  'import.run_issues': {
    id: Generated<string>
    run_id: string
    severity: string
    object: string
    source_object: string | null
    source_id: string | null
    field: string | null
    code: string
    created_at: Timestamp
  }
  'import.run_planned': {
    run_id: string
    source_object: string
    source_id: string
  }
  'import.lead_conversions': {
    system: string
    lead_id: string
    contact_id: string | null
    account_id: string | null
    deal_id: string | null
    created_at: Generated<Timestamp>
  }
  'activities.origin_keys': {
    origin_system: string
    origin_object: string
    origin_id: string
    activity_id: string
    occurred_at: Timestamp
    created_at: Timestamp
  }
  'activities.connector_keys': {
    source_system: string
    external_id: string
    activity_id: string
    occurred_at: Timestamp
    created_at: Timestamp
  }
  'dedupe.candidates': {
    id: Generated<string>
    entity_type: string
    incoming: Json
    record_id: string | null
    candidate_id: string
    score: Num
    status: string
    resolution: Json | null
    decided_by: string | null
    decided_at: Timestamp | null
    version: number
    created_at: Timestamp
  }
  'dedupe.record_links': {
    id: string
    entity_type: string
    record_a: string
    record_b: string
    source: string
    dedupe_candidate_id: string | null
    status: string
    removal_cause: string | null
    removal_reason_code: string | null
    created_by: string | null
    created_at: Timestamp
    removed_at: Timestamp | null
    version: number
  }
  'dedupe.erasure_locks': {
    record_type: string
    record_id: string
    request_id: string
    created_at: Timestamp
  }
  'dedupe.deferred_pairs': {
    entity_type: string
    record_id: string
    candidate_id: string
    request_id: string
    created_at: Timestamp
  }
  'dedupe.erasure_results': {
    request_id: string
    cause: string
    discarded: number
    processed: number
    released_at: Timestamp
  }
  'attachments.attachments': {
    id: string
    document_id: string
    version: number
    parent_type: string
    parent_id: string
    filename: string
    mime: string
    size_bytes: Num
    sha256: string
    status: string
    source: string
    storage_key: string
    upload_key: string | null
    uploaded_by: string | null
    upload_expires_at: Timestamp | null
    revision: number
    created_at: Timestamp
    anonymized_at: Timestamp | null
  }
  'settings.mail_visibility': {
    scope_type: 'company' | 'team'
    scope_key: string
    scope_id: string | null
    manager_metadata_visible: boolean
    reason: string | null
    changed_by: string
    changed_at: Timestamp
    version: number
  }
  'notifications.notifications': {
    id: string
    recipient_id: string
    kind: string
    entity_type: string
    entity_id: string
    details: Json
    source_event_id: string
    created_at: Timestamp
    read_at: Timestamp | null
  }
  'views.views': {
    id: string
    entity_type: 'account' | 'contact' | 'lead' | 'deal'
    name: string
    name_translations: Json
    visibility: 'private' | 'team'
    team_id: string | null
    filters: Json
    columns: Json
    created_by: string
    status: 'active' | 'archived'
    version: number
    created_at: Timestamp
    updated_at: Timestamp
  }
  'platform.user_preferences': {
    user_id: string
    locale: string | null
    time_zone: Generated<string | null>
    version: number
    updated_at: Timestamp
  }
  'i18n.locales': {
    id: string
    code: string
    name: string
    enabled: boolean
    fallback: string | null
    messages: Json
    messages_version: number
    version: number
    created_at: Timestamp
    updated_at: Timestamp
    changed_by: string | null
    changed_at: Timestamp | null
  }
  'privacy.erasure_requests': {
    id: string
    subject_type: 'contact' | 'lead'
    subject_id: string
    requested_subject_id: string
    status: string
    included_records: Json
    reason_code: string
    ticket_ref: string | null
    due_at: Timestamp | null
    overdue_notified_at: Timestamp | null
    requested_by: string
    requested_at: Timestamp
    decided_by: string | null
    decided_at: Timestamp | null
    decision_comment: string | null
    completed_at: Timestamp | null
    withdrawn_by: string | null
    withdrawn_at: Timestamp | null
    withdrawal: Json | null
    current_phase: number | null
    version: number
  }
  'privacy.locked_records': {
    record_type: 'contact' | 'lead'
    record_id: string
    request_id: string
  }
  'privacy.journal_checks': {
    check_name: string
    checked_at: Timestamp
    completed: number
    missing: number
    legacy_only: number
    invalid: number
    conflict: number
    problems: Json
  }
  'privacy.module_runs': {
    request_id: string
    module_id: string
    phase: number
    status: string
    counts: Json
    error_code: string | null
    deadline_at: Timestamp | null
    finished_at: Timestamp | null
    run_id: string | null
  }
  'reports.reports': {
    id: string
    entity: string
    name: string
    name_translations: Json
    description: string | null
    visibility: 'private' | 'team' | 'company'
    team_id: string | null
    definition: Json
    created_by: string
    owned_by: string | null
    status: 'active' | 'archived'
    version: number
    created_at: Timestamp
    updated_at: Timestamp
    config_key: string | null
  }
  'reports.dashboards': {
    id: string
    name: string
    name_translations: Json
    description: string | null
    visibility: 'private' | 'team' | 'company'
    team_id: string | null
    filter: Json
    components: Json
    created_by: string
    owned_by: string | null
    status: 'active' | 'archived'
    version: number
    created_at: Timestamp
    updated_at: Timestamp
    config_key: string | null
  }
  'config.imports': {
    id: string
    status: 'previewed' | 'pending_approval' | 'applied' | 'rejected' | 'withdrawn' | 'expired'
    file_name: string | null
    package: Json
    package_fingerprint: string
    format_version: number
    contract_version: string
    source_environment: string | null
    target_fingerprint: string
    items: Json
    skipped: Json
    summary: Json
    requires_approval: boolean
    approval_reasons: ColumnType<string[], string[] | undefined, string[]>
    overwrite: ColumnType<string[], string[] | undefined, string[]>
    reason: string | null
    created_by: string
    created_at: Timestamp
    requested_by: string | null
    requested_at: Timestamp | null
    expires_at: Timestamp | null
    decided_by: string | null
    decided_at: Timestamp | null
    decision_comment: string | null
    applied_by: string | null
    applied_at: Timestamp | null
    version: number
  }
  'config.item_state': {
    kind: string
    key: string
    fingerprint: string
    import_id: string
    applied_at: Timestamp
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
  'integrations.clients': {
    id: string
    name: string
    description: string | null
    keycloak_client_id: string
    status: string
    permissions: string[]
    data_scope: string
    legal_entity_id: string
    owner_id: string
    quota_per_minute: number | null
    quota_burst: number | null
    daily_limit: number | null
    erasure_participant: Generated<boolean>
    service_account_sub: string | null
    last_used_at: Timestamp | null
    created_by: string
    created_at: Timestamp
    changed_by: string | null
    changed_at: Timestamp | null
    version: Generated<number>
  }
  'integrations.erasure_notices': {
    request_id: string
    status: string
    release_cause: string | null
    records: Json
    locked_at: Timestamp
    released_at: Timestamp | null
    completed_at: Timestamp | null
  }
  'integrations.erasure_confirmations': {
    request_id: string
    client_id: string
    status: string
    due_at: Timestamp | null
    confirmed_at: Timestamp | null
    counts: Json
    updated_at: Timestamp
    // Prominutí potvrzení pozastaveného klienta a upozornění po lhůtě (ADR-250, ADR-251).
    waived_at: Timestamp | null
    waived_by: string | null
    waiver_reason: string | null
    overdue_notified_at: Timestamp | null
  }
  // Období pozastavení integračního klienta, kdo ho zahájil a ukončil (ADR-257). suspended_by null jen u pozastavení
  // bez záznamu, kdo ho provedl, z doby před migrací.
  'integrations.client_suspensions': {
    id: Generated<string>
    client_id: string
    suspended_at: Timestamp
    suspended_by: string | null
    activated_at: Timestamp | null
    activated_by: string | null
    origin: string
  }
  'webhooks.subscriptions': {
    id: string
    client_id: string
    url: string
    event_types: string[]
    status: string
    suspended_reason: string | null
    description: string | null
    secret_key_id: string
    secret_ciphertext: string
    previous_secret_key_id: string | null
    previous_secret_ciphertext: string | null
    previous_secret_expires_at: Timestamp | null
    secret_rotated_at: Timestamp | null
    failing_since: Timestamp | null
    last_success_at: Timestamp | null
    last_failure_at: Timestamp | null
    created_by: string
    created_at: Timestamp
    changed_at: Timestamp | null
    version: Generated<number>
  }
  'webhooks.deliveries': {
    id: string
    subscription_id: string
    event_id: string | null
    event_type: string
    event_version: number
    aggregate_type: string | null
    aggregate_id: string | null
    aggregate_version: number | null
    occurred_at: Timestamp
    ping: Generated<boolean>
    status: string
    skip_reason: string | null
    attempts: Generated<number>
    next_attempt_at: Timestamp | null
    lease_until: Timestamp | null
    last_status_code: number | null
    last_error_code: string | null
    last_duration_ms: number | null
    delivered_at: Timestamp | null
    created_at: Timestamp
  }
  'webhooks.attempts': {
    delivery_id: string
    attempt: number
    started_at: Timestamp
    duration_ms: number
    status_code: number | null
    error_code: string | null
    outcome: string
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

export function createDb(connectionString: string, opts: { max?: number } = {}): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString, max: opts.max ?? 10 })
  // Každé nové spojení poolu dostane spany dotazů (docs/provoz/observabilita-slo.md). Bez aktivního spanu projde beze změny.
  const server = serverOf(connectionString)
  pool.on('connect', (client) => instrumentPgClient(client as never, server))
  return { db: new Kysely<Database>({ dialect: new PostgresDialect({ pool }) }), pool }
}

// Hostitel a port databáze pro atributy spanů, bez uživatele a hesla.
function serverOf(connectionString: string): { address?: string; port?: number } {
  try {
    const url = new URL(connectionString)
    return { address: url.hostname || undefined, port: Number(url.port || 5432) }
  } catch {
    return {}
  }
}
