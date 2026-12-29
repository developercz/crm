import type { CustomField, ImportIssue, ImportMapping, ImportMappingWrite, ImportObject, ImportObjectCounts, ImportRun, ImportSource, ImportSourceCatalog } from '../src/api/types'
import type { Query } from '../src/api/client'
import { apiProblem as problem } from './problem'

const OBJECTS: ImportObject[] = ['accounts', 'contacts', 'leads', 'deals', 'activities', 'tasks']
export const NOT_HANDLED = Symbol('not-handled')

// Import dat v paměti pro testy obrazovek a ukázku (ADR-143). Tvar odpovídá kontraktu v1.28. Pracovník běhů je funkce
// advance, kterou test volá ručně a ukázka v intervalu. Krok posune každý čekající nebo běžící běh o jeden stav.
// Zdroj je jeden, HubSpot, obrazovky ale berou seznam zdrojů z API.
// Mapování vlastních polí ověřuje proti metadatům vlastních polí ukázky (fields) stejnými pravidly jako API (ADR-204).
export function fakeImport(deps: { me: string; other: string; stages: { open: string; gated: string }; fields?: () => CustomField[] }) {
  const sources: ImportSource[] = [{ source: 'hubspot', enabled: true, configured: true, mapping_version: 1 }]
  const catalog: ImportSourceCatalog = {
    source: 'hubspot',
    account_id: '24681357',
    currency: 'CZK',
    deal_pipelines: [
      {
        id: 'default',
        label: 'Obchodní pipeline',
        archived: false,
        stages: [
          { id: 'appointmentscheduled', label: 'Schůzka domluvena', archived: false, closed: false, won: null, probability: 0.2 },
          { id: 'qualifiedtobuy', label: 'Kvalifikováno', archived: false, closed: false, won: null, probability: 0.4 },
          { id: 'presentationscheduled', label: 'Prezentace', archived: false, closed: false, won: null, probability: 0.6 },
          { id: 'contractsent', label: 'Smlouva odeslána', archived: false, closed: false, won: null, probability: 0.9 },
          { id: 'closedwon', label: 'Uzavřeno vyhráno', archived: false, closed: true, won: null, probability: 1 },
          { id: 'closedlost', label: 'Uzavřeno prohráno', archived: false, closed: true, won: null, probability: 0 },
        ],
      },
      { id: 'old', label: 'Stará pipeline', archived: true, stages: [{ id: 'old-open', label: 'Rozpracováno', archived: false, closed: false, won: null, probability: 0.5 }] },
    ],
    lead_pipelines: [
      // Leady HubSpotu jsou kontakty ve fázi životního cyklu lead, fáze je stav leadu kontaktu a stav bez hodnoty
      // má prázdný popisek (ADR-160).
      {
        id: 'lead',
        label: 'Stav leadu',
        archived: false,
        stages: [
          { id: 'NEW', label: 'Nový', archived: false, closed: null, won: null, probability: null },
          { id: 'ATTEMPTED_TO_CONTACT', label: 'Kontaktujeme', archived: false, closed: null, won: null, probability: null },
          { id: 'CONNECTED', label: 'Kvalifikovaný', archived: false, closed: null, won: null, probability: null },
          { id: 'UNQUALIFIED', label: 'Bez zájmu', archived: false, closed: null, won: null, probability: null },
          { id: '_none', label: '', archived: false, closed: null, won: null, probability: null },
        ],
      },
    ],
    // Vlastnosti objektů pro mapování vlastních polí (ADR-204). Leady HubSpotu mají vlastnosti kontaktů (ADR-160).
    properties: {
      accounts: [
        { name: 'industry', label: 'Odvětví', type: 'enumeration', options: [{ value: 'TECHNOLOGY', label: 'Technologie' }, { value: 'ENERGY', label: 'Energetika' }, { value: 'MACHINERY', label: 'Strojírenství' }, { value: 'RETAIL', label: 'Maloobchod' }] },
        { name: 'numberofemployees', label: 'Počet zaměstnanců', type: 'number', options: [] },
      ],
      contacts: [
        { name: 'date_of_birth', label: 'Datum narození', type: 'date', options: [] },
        { name: 'hs_language', label: 'Jazyk', type: 'enumeration', options: [{ value: 'cs', label: 'Čeština' }, { value: 'en', label: 'Angličtina' }] },
      ],
      leads: [{ name: 'date_of_birth', label: 'Datum narození', type: 'date', options: [] }],
      deals: [{ name: 'hs_priority', label: 'Priorita', type: 'enumeration', options: [{ value: 'high', label: 'Vysoká' }, { value: 'low', label: 'Nízká' }] }],
    },
    owners: [
      { id: '101', name: 'Jana Nováková', email: 'jana@example.cz', archived: false },
      { id: '102', name: 'Petr Svoboda', email: 'petr@example.cz', archived: false },
      { id: '103', name: null, email: 'byvaly@example.cz', archived: true },
    ],
  }
  // Uložené mapování verze 1: jedna otevřená fáze obchodu, fáze leadu Bez zájmu a dva vlastníci zatím chybí.
  const mapping: ImportMapping = {
    source: 'hubspot',
    version: 1,
    deal_stages: [
      { source_pipeline_id: 'default', source_stage_id: 'appointmentscheduled', stage_id: deps.stages.open },
      { source_pipeline_id: 'default', source_stage_id: 'qualifiedtobuy', stage_id: deps.stages.open },
      { source_pipeline_id: 'default', source_stage_id: 'presentationscheduled', stage_id: deps.stages.gated },
    ],
    lead_stages: [
      { source_pipeline_id: 'lead', source_stage_id: 'NEW', status: 'new' },
      { source_pipeline_id: 'lead', source_stage_id: 'ATTEMPTED_TO_CONTACT', status: 'contacted' },
      { source_pipeline_id: 'lead', source_stage_id: 'CONNECTED', status: 'qualified' },
      { source_pipeline_id: 'lead', source_stage_id: '_none', status: 'new' },
    ],
    owners: [{ source_owner_id: '101', user_id: deps.me }],
    ico_property: null,
    custom_fields: [{ object: 'accounts', source_property: 'industry', field_key: 'obor', value_map: [{ source_value: 'TECHNOLOGY', code: 'it' }, { source_value: 'ENERGY', code: 'energetika' }] }],
    // Výchozí jazyk komunikace HubSpotu je standardní vlastnost hs_language (ADR-253).
    preferred_locale: { contacts: { source_property: 'hs_language' }, leads: { source_property: 'hs_language' } },
    changed_by: deps.other,
    changed_at: '2026-12-09T09:00:00Z',
  }
  const zero = (): ImportObjectCounts => ({ read: 0, out_of_scope: 0, created: 0, existing: 0, failed: 0, locked: 0, dedupe_candidates: 0 })
  const emptyCounts = () => Object.fromEntries(OBJECTS.map((o) => [o, zero()])) as ImportRun['counts']
  const FULL: Record<ImportObject, ImportObjectCounts> = {
    accounts: { read: 180, out_of_scope: 0, created: 172, existing: 0, failed: 2, locked: 0, dedupe_candidates: 6 },
    contacts: { read: 420, out_of_scope: 0, created: 401, existing: 0, failed: 12, locked: 1, dedupe_candidates: 9 },
    leads: { read: 95, out_of_scope: 0, created: 88, existing: 0, failed: 7, locked: 0, dedupe_candidates: 2 },
    deals: { read: 140, out_of_scope: 61, created: 76, existing: 0, failed: 3, locked: 0, dedupe_candidates: 0 },
    activities: { read: 2600, out_of_scope: 900, created: 1688, existing: 0, failed: 12, locked: 0, dedupe_candidates: 0 },
    tasks: { read: 210, out_of_scope: 130, created: 80, existing: 0, failed: 0, locked: 0, dedupe_candidates: 0 },
  }
  const scopeOf = (since = '2024-12-21', objects = OBJECTS) => ({ objects, deals: 'open' as const, activities_since: since, attachments: false })
  const run = (id: string, extra: Partial<ImportRun>): ImportRun => ({
    id, source: 'hubspot', mode: 'dry_run', status: 'completed', stop_reason: null, error_code: null, scope: scopeOf(), dry_run_id: null, live_run_id: null, mapping_version: 1,
    source_account_id: catalog.account_id, default_owner_id: null, default_phone_prefix: '+420', current_object: null, counts: emptyCounts(), issue_count: 0, rule_violations: [],
    created_by: deps.other, created_at: '2026-12-10T09:00:00Z', started_at: '2026-12-10T09:00:05Z', finished_at: '2026-12-10T09:04:00Z', version: 4, ...extra,
  })
  const R = (n: number) => `a1000000-0000-4000-8000-00000000000${n}`
  const RULE = '97100000-0000-4000-8000-000000000001'
  const issues = new Map<string, ImportIssue[]>()
  let issueId = 1
  const FIELD_ISSUES: Pick<ImportIssue, 'severity' | 'object' | 'field' | 'code'>[] = [
    { severity: 'warning', object: 'contacts', field: 'email', code: 'api.import.neplatny_email' },
    { severity: 'warning', object: 'contacts', field: 'phone', code: 'api.import.neplatny_telefon' },
    { severity: 'error', object: 'contacts', field: 'last_name', code: 'api.import.chybi_prijmeni' },
    { severity: 'warning', object: 'accounts', field: 'ico', code: 'api.import.neplatne_ico' },
    { severity: 'error', object: 'deals', field: 'currency', code: 'api.import.nepodporovana_mena' },
    { severity: 'error', object: 'activities', field: 'links', code: 'api.import.aktivita_bez_zaznamu' },
    // Nepřevedená hodnota vlastního pole: záznam se převede bez ní (ADR-204).
    { severity: 'warning', object: 'accounts', field: 'custom.obor', code: 'api.import.hodnota_neni_v_ciselniku' },
  ]
  const fieldIssues = (count: number, severity?: ImportIssue['severity']) =>
    Array.from({ length: count }, (_, i) => FIELD_ISSUES[i % FIELD_ISSUES.length]!)
      .filter((x) => !severity || x.severity === severity)
      .map((x, i) => ({ ...x, id: issueId++, source_id: String(5000 + i), created_at: '2026-12-10T09:02:00Z' }))
  const runs: ImportRun[] = [
    // Přehled porušení pravidel ve zkušebním běhu jen s počty bez hodnot (ADR-204).
    run(R(1), { counts: structuredClone(FULL), issue_count: 0, rule_violations: [{ rule_id: RULE, entity: 'account', name: 'Firma s oborem', count: 14 }, { rule_id: '97100000-0000-4000-8000-000000000002', entity: 'deal', name: null, count: 3 }] }),
    run(R(2), { status: 'failed', error_code: 'source_unauthorized', created_at: '2026-12-05T08:00:00Z', started_at: '2026-12-05T08:00:04Z', finished_at: '2026-12-05T08:00:06Z', source_account_id: null, version: 3 }),
  ]
  issues.set(R(1), fieldIssues(8))
  runs[0]!.issue_count = issues.get(R(1))!.length
  let nextRun = 3
  const key = (p: string, s: string) => `${p}/${s}`

  // Problémy podle uloženého mapování jako kontrola před během v API.
  const mappingIssues = (scope: ImportRun['scope'], ownerId: string | null): ImportIssue[] => {
    const out: Omit<ImportIssue, 'id' | 'created_at'>[] = []
    const deals = new Set(mapping.deal_stages.map((m) => key(m.source_pipeline_id, m.source_stage_id)))
    const leads = new Set(mapping.lead_stages.map((m) => key(m.source_pipeline_id, m.source_stage_id)))
    if (scope.objects?.includes('deals'))
      for (const p of catalog.deal_pipelines.filter((x) => !x.archived))
        for (const s of p.stages.filter((x) => !x.archived && x.closed !== true && !deals.has(key(p.id, x.id)))) out.push({ severity: 'error', object: 'deal_stage', source_id: s.id, field: p.id, code: 'api.import.faze_nemapovana' })
    if (scope.objects?.includes('leads'))
      for (const p of catalog.lead_pipelines.filter((x) => !x.archived))
        for (const s of p.stages.filter((x) => !x.archived && !leads.has(key(p.id, x.id)))) out.push({ severity: 'error', object: 'lead_stage', source_id: s.id, field: p.id, code: 'api.import.faze_nemapovana' })
    if (!ownerId) for (const o of catalog.owners.filter((x) => !mapping.owners.some((m) => m.source_owner_id === x.id))) out.push({ severity: 'error', object: 'owner', source_id: o.id, field: null, code: 'api.import.vlastnik_nemapovany' })
    return out.map((x) => ({ ...x, id: issueId++, created_at: '2026-12-21T10:00:00Z' }))
  }

  const advance = () => {
    for (const r of runs.filter((x) => x.status === 'queued' || x.status === 'running')) {
      if (r.status === 'queued') {
        Object.assign(r, { status: 'running', started_at: new Date().toISOString(), current_object: r.scope.objects?.[0] ?? 'accounts', source_account_id: catalog.account_id, version: r.version + 1 })
        const first = r.current_object as ImportObject
        r.counts[first] = { ...zero(), read: 100, created: 96 }
        continue
      }
      const found = r.mode === 'dry_run' ? [...mappingIssues(r.scope, r.default_owner_id), ...fieldIssues(55)] : fieldIssues(12, 'warning')
      const blocking = r.mode === 'live' && mappingIssues(r.scope, r.default_owner_id).find((x) => x.object !== 'owner')
      issues.set(r.id, blocking ? [blocking] : found)
      const counts = emptyCounts()
      if (!blocking) for (const o of r.scope.objects ?? OBJECTS) counts[o] = { ...FULL[o] }
      const violations: ImportRun['rule_violations'] = r.mode === 'dry_run' && !blocking && !mapping.custom_fields.some((c) => c.field_key === 'obor') ? [{ rule_id: RULE, entity: 'account', name: 'Firma s oborem', count: FULL.accounts.created }] : []
      Object.assign(r, {
        rule_violations: violations,
        status: blocking ? 'stopped' : 'completed',
        stop_reason: blocking ? 'unmapped_stage' : null,
        current_object: null,
        counts,
        issue_count: issues.get(r.id)!.length,
        finished_at: new Date().toISOString(),
        version: r.version + 1,
      })
    }
  }

  const get = (path: string, query?: Query): unknown => {
    if (path === '/v1/import/sources') return { items: structuredClone(sources) }
    const cat = path.match(/^\/v1\/import\/sources\/([^/]+)\/catalog$/)
    if (cat) {
      const s = sources.find((x) => x.source === cat[1])
      if (!s || !s.enabled || !s.configured) throw problem(409, 'conflict', { key: 'api.import.zdroj_neni_zapnuty' })
      return structuredClone(catalog)
    }
    const map = path.match(/^\/v1\/import\/sources\/([^/]+)\/mapping$/)
    if (map) return structuredClone(mapping)
    if (path === '/v1/import/runs') {
      const all = runs.filter((r) => !query?.status || r.status === query.status).sort((a, b) => b.created_at.localeCompare(a.created_at))
      const start = query?.cursor ? all.findIndex((r) => r.id === query.cursor) + 1 : 0
      const limit = Number(query?.limit ?? 50)
      const slice = all.slice(start, start + limit)
      return { items: structuredClone(slice), next_cursor: start + limit < all.length ? slice.at(-1)!.id : null }
    }
    const iss = path.match(/^\/v1\/import\/runs\/([^/]+)\/issues$/)
    if (iss) {
      if (!runs.some((r) => r.id === iss[1])) throw problem(404, 'not-found')
      const all = (issues.get(iss[1]!) ?? []).filter((i) => !query?.severity || i.severity === query.severity)
      const start = query?.cursor ? all.findIndex((i) => String(i.id) === query.cursor) + 1 : 0
      const limit = Number(query?.limit ?? 50)
      const slice = all.slice(start, start + limit)
      return { items: structuredClone(slice), next_cursor: start + limit < all.length ? String(slice.at(-1)!.id) : null }
    }
    const one = path.match(/^\/v1\/import\/runs\/([^/]+)$/)
    if (one) {
      const r = runs.find((x) => x.id === one[1])
      if (!r) throw problem(404, 'not-found')
      return structuredClone(r)
    }
    return NOT_HANDLED
  }

  const post = (path: string, body: unknown, o: { ifMatch?: number }): unknown => {
    if (path === '/v1/import/runs') {
      const b = body as { source: string; mode: 'dry_run' | 'live'; scope?: Partial<ImportRun['scope']>; dry_run_id?: string; default_owner_id?: string | null; default_phone_prefix?: string }
      const s = sources.find((x) => x.source === b.source)
      if (!s?.enabled) throw problem(409, 'conflict', { key: 'api.import.zdroj_neni_zapnuty' })
      let created: ImportRun
      const id = `a1000000-0000-4000-8000-0000000001${String(nextRun++).padStart(2, '0')}`
      if (b.mode === 'dry_run') {
        if (b.scope?.attachments) throw problem(422, 'validation', undefined, [{ field: 'scope.attachments', key: 'api.import.prilohy_zdroj_neprevadi' }])
        created = run(id, {
          status: 'queued', scope: scopeOf(b.scope?.activities_since, b.scope?.objects ?? OBJECTS), mapping_version: mapping.version, default_owner_id: b.default_owner_id ?? null,
          default_phone_prefix: b.default_phone_prefix ?? '+420', source_account_id: null, created_by: deps.me, created_at: new Date().toISOString(), started_at: null, finished_at: null, version: 1,
        })
      } else {
        const extra = (['scope', 'default_owner_id', 'default_phone_prefix'] as const).filter((k) => b[k] !== undefined)
        if (extra.length) throw problem(422, 'validation', undefined, extra.map((field) => ({ field, key: 'api.import.ostry_beh_prebira_zkusebni' })))
        const dry = runs.find((r) => r.id === b.dry_run_id && r.mode === 'dry_run')
        if (!dry) throw problem(422, 'validation', undefined, [{ field: 'dry_run_id', key: 'api.import.zkusebni_beh_neexistuje' }])
        if (dry.status !== 'completed') throw problem(409, 'conflict', { key: 'api.import.zkusebni_beh_nedokoncen' })
        if (dry.mapping_version !== mapping.version) throw problem(409, 'conflict', { key: 'api.import.mapovani_se_zmenilo' })
        if (dry.live_run_id) throw problem(409, 'conflict', { key: 'api.import.ostry_beh_uz_existuje' })
        created = run(id, {
          mode: 'live', status: 'queued', scope: structuredClone(dry.scope), dry_run_id: dry.id, mapping_version: mapping.version, default_owner_id: dry.default_owner_id,
          default_phone_prefix: dry.default_phone_prefix, source_account_id: null, created_by: deps.me, created_at: new Date().toISOString(), started_at: null, finished_at: null, version: 1,
        })
      }
      if (runs.some((r) => r.status === 'queued' || r.status === 'running')) throw problem(409, 'conflict', { key: 'api.import.jiny_beh_probiha' })
      runs.push(created)
      // Ze zkušebního běhu jen jeden ostrý běh (ADR-160).
      if (created.dry_run_id) Object.assign(runs.find((r) => r.id === created.dry_run_id)!, { live_run_id: created.id })
      issues.set(id, [])
      return structuredClone(created)
    }
    const cancel = path.match(/^\/v1\/import\/runs\/([^/]+)\/cancel$/)
    if (cancel) {
      const r = runs.find((x) => x.id === cancel[1])
      if (!r) throw problem(404, 'not-found')
      if (o.ifMatch !== r.version) throw problem(412, 'precondition-failed')
      if (r.status !== 'queued' && r.status !== 'running') throw problem(409, 'invalid-transition', { key: 'api.import.beh_nelze_zrusit' })
      // Ostrý běh zrušený před zahájením další ostrý běh ze stejného zkušebního neblokuje (ADR-160).
      if (r.mode === 'live' && !r.started_at) Object.assign(runs.find((x) => x.id === r.dry_run_id)!, { live_run_id: null })
      Object.assign(r, { status: 'cancelled', current_object: null, finished_at: new Date().toISOString(), version: r.version + 1 })
      return structuredClone(r)
    }
    return NOT_HANDLED
  }

  // Pravidla mapování vlastních polí jako v API (ADR-204).
  const ENTITY = { accounts: 'account', contacts: 'contact', leads: 'lead', deals: 'deal' } as const
  const customErrors = (items: ImportMapping['custom_fields']) => {
    const out: { field: string; key: string; params?: Record<string, unknown> }[] = []
    const seen = new Set<string>()
    items.forEach((m, i) => {
      const at = `custom_fields[${i}]`
      const f = (deps.fields?.() ?? []).find((x) => x.entity === ENTITY[m.object] && x.key === m.field_key)
      if (!f || f.status !== 'active') return void out.push({ field: `${at}.field_key`, key: 'api.import.cilove_pole_neexistuje' })
      if (seen.has(`${f.entity}:${f.key}`)) out.push({ field: `${at}.field_key`, key: 'api.import.mapovani_zdvojene' })
      seen.add(`${f.entity}:${f.key}`)
      if (m.value_map?.length && f.type !== 'picklist' && f.type !== 'multi_picklist') return void out.push({ field: `${at}.value_map`, key: 'api.import.mapa_hodnot_jen_u_ciselniku' })
      for (const [j, v] of (m.value_map ?? []).entries()) {
        if (!f.options.some((o) => o.code === v.code && o.active)) out.push({ field: `${at}.value_map[${j}].code`, key: 'api.custom_fields.volba_neni_aktivni', params: { codes: [v.code] } })
      }
    })
    return out
  }

  const put = (path: string, body: unknown, o: { ifMatch?: number }, me: string): unknown => {
    const map = path.match(/^\/v1\/import\/sources\/([^/]+)\/mapping$/)
    if (!map) return NOT_HANDLED
    if (mapping.version > 0 && o.ifMatch === undefined) throw problem(428, 'precondition-required')
    if (mapping.version > 0 && o.ifMatch !== mapping.version) throw problem(412, 'precondition-failed')
    const b = body as ImportMappingWrite
    const errors = customErrors(b.custom_fields ?? [])
    if (errors.length) throw problem(422, 'validation', undefined, errors)
    Object.assign(mapping, structuredClone({ ...b, custom_fields: b.custom_fields ?? [] }), { version: mapping.version + 1, changed_by: me, changed_at: new Date().toISOString() })
    sources.find((s) => s.source === map[1])!.mapping_version = mapping.version
    return structuredClone(mapping)
  }

  return { get, post, put, advance, sources, catalog, mapping, runs, issues, runId: R }
}
