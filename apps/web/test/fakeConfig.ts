import type { ConfigDiffItem, ConfigImport, ConfigPackage } from '../src/api/types'
import { PERMISSIONS } from '../src/api/catalog'
import { apiProblem, forbidden } from './problem'
import { NOT_HANDLED } from './fakeImport'

// Konfigurace mezi prostředími v ukázce (ADR-211, ADR-212). Rozdíl balíčku proti stavu ukázky počítá podle stejných pravidel
// jako API zjednodušeně: nová položka je add, shodná unchanged, změna typu vlastního pole incompatible, položka změněná
// v ukázce od posledního importu changed_in_target a ostatní změna change. Chyby mají klíče textů z katalogu.

type Deps = { me: string; other: string; can(permission: string): boolean }
type Item = Omit<ConfigPackage['items'][number], 'data'> & { data: Record<string, unknown> }

const FP = (n: number) => n.toString(16).padStart(64, '0')
const canonical = (v: unknown): string =>
  v === null || typeof v !== 'object' ? JSON.stringify(v ?? null) : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`
const SENSITIVE = new Set(PERMISSIONS.filter((p) => p.sensitive).map((p) => p.name))

// Stav ukázky ve tvaru balíčku. Položka obor byla v ukázce změněna od posledního importu.
const CURRENT: Item[] = [
  { kind: 'role', key: 'sales', status: 'active', fingerprint: FP(1), data: { permissions: ['crm:accounts:read', 'crm:accounts:write', 'crm:deals:read', 'crm:deals:write'] } },
  { kind: 'policy', key: 'deal_reopen_enabled', status: 'active', fingerprint: FP(2), data: { value: true } },
  { kind: 'custom_field', key: 'account.obor', status: 'active', fingerprint: FP(3), data: { entity: 'account', key: 'obor', type: 'picklist', label: 'Obor', label_translations: {}, options: [{ code: 'it', label: 'IT', label_translations: {}, active: true }] } },
  { kind: 'custom_field', key: 'contact.datum_narozeni', status: 'active', fingerprint: FP(4), data: { entity: 'contact', key: 'datum_narozeni', type: 'date', label: 'Datum narození', label_translations: {}, personal: true } },
  { kind: 'reason_code', key: 'deal_loss.cena', status: 'active', fingerprint: FP(5), data: { list: 'deal_loss', code: 'cena', label: 'Cena', label_translations: {}, order: 10 } },
]
const CHANGED_IN_TARGET = new Set(['custom_field/account.obor'])

export function fakeConfig(deps: Deps) {
  let seq = 0
  const id = () => `c0f10000-0000-4000-8000-${String(++seq).padStart(12, '0')}`
  const imports: ConfigImport[] = []
  const base = (over: Partial<ConfigImport>): ConfigImport => ({
    id: id(),
    status: 'previewed',
    file_name: 'crm-konfigurace-2026-12-20.json',
    package_fingerprint: FP(99),
    format_version: 1,
    contract_version: '1.50.0',
    source_environment: 'staging',
    summary: { add: 0, change: 0, archive: 0, unchanged: 0, conflict: 0 },
    skipped: [],
    requires_approval: false,
    approval_reasons: [],
    overwrite: [],
    reason: null,
    created_by: deps.me,
    created_at: '2026-12-20T09:00:00Z',
    requested_by: null,
    requested_at: null,
    expires_at: null,
    decided_by: null,
    decided_at: null,
    decision_comment: null,
    applied_by: null,
    applied_at: null,
    version: 1,
    items: [],
    ...over,
  })
  const summarize = (items: ConfigDiffItem[]) => {
    const s = { add: 0, change: 0, archive: 0, unchanged: 0, conflict: 0 }
    for (const i of items) s[i.action]++
    return s
  }
  const diff = (pkg: ConfigPackage): ConfigDiffItem[] => {
    const current = new Map(CURRENT.map((i) => [`${i.kind}/${i.key}`, i]))
    return (pkg.items as unknown as Item[]).map((p) => {
      const ref = `${p.kind}/${p.key}`
      const t = current.get(ref)
      const d: ConfigDiffItem = { kind: p.kind, key: p.key, module: 'settings', label: String(p.data.label ?? p.data.name ?? p.key), action: 'unchanged', reason: 'same', proposed: null, resolvable: false, incompatible: [], sensitive: [], changes: [], errors: [] }
      if (!t) return { ...d, action: 'add', reason: 'new', changes: [{ path: '(položka)', before: null, after: p.data }] }
      if (canonical(t.data) === canonical(p.data)) return d
      const changes = Object.keys({ ...t.data, ...p.data })
        .filter((k) => canonical(t.data[k]) !== canonical(p.data[k]))
        .map((k) => ({ path: k, before: t.data[k] ?? null, after: p.data[k] ?? null }))
      const before = new Set((t.data.permissions as string[] | undefined) ?? [])
      const after = new Set((p.data.permissions as string[] | undefined) ?? [])
      const sensitive = [...new Set([...before, ...after])].filter((x) => before.has(x) !== after.has(x) && SENSITIVE.has(x)).sort()
      if (p.kind === 'custom_field' && t.data.type !== p.data.type) return { ...d, changes, action: 'conflict', reason: 'incompatible', incompatible: ['custom_field_type'], proposed: 'change' }
      if (CHANGED_IN_TARGET.has(ref)) return { ...d, changes, sensitive, action: 'conflict', reason: 'changed_in_target', proposed: 'change', resolvable: true }
      return { ...d, changes, sensitive, action: 'change', reason: 'changed_in_source' }
    })
  }
  // Historie: jeden použitý import a jeden čekající na schválení od jiného správce.
  const appliedItems: ConfigDiffItem[] = [{ kind: 'reason_code', key: 'deal_loss.cena', module: 'settings', label: 'Cena', action: 'add', reason: 'new', proposed: null, resolvable: false, incompatible: [], sensitive: [], changes: [], errors: [] }]
  imports.push(base({ status: 'applied', items: appliedItems, summary: summarize(appliedItems), applied_by: deps.me, applied_at: '2026-12-20T09:05:00Z', reason: 'Číselník důvodů z testu' }))
  const pendingItems: ConfigDiffItem[] = [
    { kind: 'role', key: 'manager', module: 'access', label: 'manager', action: 'change', reason: 'changed_in_source', proposed: null, resolvable: false, incompatible: [], sensitive: ['crm:products:cost'], changes: [{ path: 'permissions.3', before: null, after: 'crm:products:cost' }], errors: [] },
  ]
  imports.unshift(
    base({ status: 'pending_approval', created_by: deps.other, created_at: '2026-12-26T14:00:00Z', items: pendingItems, summary: summarize(pendingItems), requires_approval: true, approval_reasons: ['sensitive_permissions'], requested_by: deps.other, requested_at: '2026-12-26T14:05:00Z', expires_at: '2027-01-02T14:05:00Z', reason: 'Marže pro manažery', version: 2 }),
  )
  const find = (path: string) => {
    const m = path.match(/^\/v1\/settings\/config\/imports\/([^/]+)/)
    const imp = m ? imports.find((i) => i.id === m[1]) : undefined
    if (!imp) throw apiProblem(404, 'not-found')
    return imp
  }
  const need = (permission: string) => {
    if (!deps.can(permission)) throw forbidden(permission)
  }
  return {
    imports,
    get(path: string): unknown {
      if (path === '/v1/settings/config/export') {
        need('crm:settings:config_export')
        return { format: 'crm-config-package', format_version: 1, contract_version: '1.50.0', exported_at: '2026-12-27T10:00:00Z', source: { environment: 'demo' }, modules: ['access', 'settings'], kinds: ['role', 'policy', 'custom_field', 'reason_code'], items: structuredClone(CURRENT) as unknown as ConfigPackage['items'], skipped: [{ kind: 'report', key: 'r1', reason: 'environment_reference' }], fingerprint: FP(98) } satisfies ConfigPackage
      }
      if (path === '/v1/settings/config/imports') return { items: imports.map(({ items: _items, ...rest }) => structuredClone(rest)), next_cursor: null }
      if (/^\/v1\/settings\/config\/imports\/[^/]+$/.test(path)) return structuredClone(find(path))
      return NOT_HANDLED
    },
    post(path: string, body: Record<string, unknown>, o: { ifMatch?: number }): unknown {
      if (path === '/v1/settings/config/imports') {
        need('crm:settings:config_import')
        const pkg = body.package as ConfigPackage
        if (pkg.format_version !== 1) throw apiProblem(422, 'validation', undefined, [{ field: 'package.format_version', key: 'api.config.nepodporovana_verze_formatu', params: { version: pkg.format_version, supported: 1 } }])
        const items = diff(pkg)
        const sensitive = items.some((i) => i.sensitive.length)
        const imp = base({ file_name: (body.file_name as string | null) ?? null, source_environment: pkg.source.environment, contract_version: pkg.contract_version, created_at: '2026-12-27T10:30:00Z', items, summary: summarize(items), requires_approval: sensitive, approval_reasons: sensitive ? ['sensitive_permissions'] : [], skipped: pkg.skipped })
        imports.unshift(imp)
        return structuredClone(imp)
      }
      const m = path.match(/\/(apply|decision|withdraw)$/)
      if (!m || !path.startsWith('/v1/settings/config/imports/')) return NOT_HANDLED
      const imp = find(path)
      if (o.ifMatch !== imp.version) throw apiProblem(412, 'precondition-failed')
      if (m[1] === 'apply') {
        need('crm:settings:config_import')
        if (imp.status !== 'previewed') throw apiProblem(409, 'invalid-transition', { key: 'api.config.import_neni_v_nahledu' })
        const overwrite = (body.overwrite as string[] | undefined) ?? []
        const blocking = imp.items.filter((i) => i.action === 'conflict' && !(i.resolvable && overwrite.includes(`${i.kind}/${i.key}`)))
        if (blocking.length) throw apiProblem(409, 'conflict', { key: 'api.config.nevyresene_konflikty', params: { count: blocking.length } })
        Object.assign(imp, { overwrite, reason: body.reason as string, version: imp.version + 1 })
        if (imp.requires_approval) Object.assign(imp, { status: 'pending_approval', requested_by: deps.me, requested_at: '2026-12-27T10:35:00Z', expires_at: '2027-01-03T10:35:00Z' })
        else Object.assign(imp, { status: 'applied', applied_by: deps.me, applied_at: '2026-12-27T10:35:00Z' })
        return structuredClone(imp)
      }
      if (imp.status !== 'pending_approval') throw apiProblem(409, 'invalid-transition', { key: 'api.config.import_neceka_na_schvaleni' })
      if (m[1] === 'withdraw') {
        if (imp.requested_by !== deps.me) throw apiProblem(403, 'forbidden', { key: 'api.config.stahnout_jen_zadatel' })
        Object.assign(imp, { status: 'withdrawn', decision_comment: body.reason as string, version: imp.version + 1 })
        return structuredClone(imp)
      }
      need('crm:settings:admin')
      if (imp.requested_by === deps.me) throw apiProblem(403, 'forbidden', { key: 'api.config.schvalovatel_jiny' })
      if (body.decision === 'reject' && !body.comment) throw apiProblem(422, 'validation', undefined, [{ field: 'comment', key: 'api.config.povinne_pro_reject' }])
      const approved = body.decision === 'approve'
      Object.assign(imp, { status: approved ? 'applied' : 'rejected', decided_by: deps.me, decided_at: '2026-12-27T10:40:00Z', decision_comment: (body.comment as string | undefined) ?? null, ...(approved ? { applied_by: deps.me, applied_at: '2026-12-27T10:40:00Z' } : {}), version: imp.version + 1 })
      return structuredClone(imp)
    },
  }
}
