import type { Dashboard, DashboardComponent, DashboardFilter, Report } from '../../api/types'

// Pravidla dashboardu ve webu (ADR-190, ADR-191). O platnosti rozhoduje API, web jen nenabídne, co by API odmítlo.

export const GRID_COLUMNS = 12
export const WIDTHS = [3, 4, 6, 8, 12] as const
export const HEIGHTS = [1, 2, 3, 4] as const
// Kolik komponent web spouští naráz. Pool reportů v podu je malý (REPORTS_POOL_MAX) a API pustí jednomu uživateli o jedno
// vyhodnocení méně, než má pool, ostatní by jen čekaly na serveru.
export const CONCURRENCY = 2

export type Visibility = Dashboard['visibility']
type Session = { user: { id: string }; can(p: string): boolean }

// Kdo smí dashboard měnit, stejně jako report (ADR-184, ADR-190), podle vlastníka (ADR-194).
export function canManageDashboard(s: Session, d: Pick<Dashboard, 'visibility' | 'owner_id'>) {
  if (!s.can('crm:reports:write')) return false
  if (d.visibility === 'private') return d.owner_id === s.user.id
  if (d.visibility === 'company') return s.can('crm:settings:admin')
  return s.can('crm:settings:admin') || (d.owner_id === s.user.id && s.can('crm:reports:share'))
}

// Report, který uvidí každý čtenář dashboardu: soukromý dashboard cokoli, dashboard týmu reporty firmy a téhož týmu,
// dashboard firmy jen reporty firmy.
export function fitsAudience(r: Pick<Report, 'visibility' | 'team_id' | 'status'>, visibility: Visibility, teamId: string | null) {
  if (r.status !== 'active') return false
  if (visibility === 'private' || r.visibility === 'company') return true
  return visibility === 'team' && r.visibility === 'team' && r.team_id === teamId
}

// Rozložení komponent podle pořadí po řádcích mřížky 12 sloupců: zleva doprava, nový řádek, když se komponenta nevejde.
// Řádek je vysoký jako jeho nejvyšší komponenta, takže se komponenty nikdy nepřekrývají.
export function flow<T extends { w: number; h: number }>(items: T[]): (T & { x: number; y: number })[] {
  let x = 0
  let y = 0
  let rowHeight = 0
  return items.map((item) => {
    if (x + item.w > GRID_COLUMNS) {
      y += rowHeight
      x = 0
      rowHeight = 0
    }
    const placed = { ...item, x, y }
    x += item.w
    rowHeight = Math.max(rowHeight, item.h)
    return placed
  })
}

// Pořadí komponent uloženého dashboardu pro čtení a editor: po řádcích a zleva doprava.
export const ordered = <T extends Pick<DashboardComponent, 'x' | 'y'>>(items: T[]) => [...items].sort((a, b) => a.y - b.y || a.x - b.x)

// Filtr dashboardu v adrese stránky, aby šel sdílet odkazem a zpět v prohlížeči vrátil předchozí filtr. Bez parametrů
// platí uložený filtr dashboardu.
const UNITS = ['day', 'week', 'month', 'quarter', 'year'] as const
const KINDS = ['account', 'contact', 'lead', 'deal'] as const
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const FILTER_PARAMS = ['period', 'team', 'owner', 'entity', 'record'] as const

// Pevné období od a do (ADR-195): kalendářní dny RRRR-MM-DD, které se neposouvají podle pásma, a od nejvýš do.
const DAY = /^\d{4}-\d{2}-\d{2}$/
export const validDay = (v: string) => DAY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v)
export function rangeError(from: string, to: string): 'missing' | 'invalid' | 'order' | null {
  if (!from || !to) return 'missing'
  if (!validDay(from) || !validDay(to)) return 'invalid'
  return from > to ? 'order' : null
}
function parseRange(value: string): { from: string; to: string } | null {
  const [from, to] = value.split('..')
  return from !== undefined && to !== undefined && rangeError(from, to) === null ? { from, to } : null
}

export function filterFromParams(params: URLSearchParams, saved: DashboardFilter): DashboardFilter {
  if (!FILTER_PARAMS.some((k) => params.has(k))) return saved
  const out: DashboardFilter = {}
  const range = parseRange(params.get('period') ?? '')
  const [unit, offset] = (params.get('period') ?? '').split(':')
  if (range) out.period = range
  else if ((UNITS as readonly string[]).includes(unit ?? '') && /^-?\d{1,3}$/.test(offset ?? '')) out.period = { unit: unit as (typeof UNITS)[number], offset: Number(offset) }
  const team = params.get('team')
  if (team && UUID.test(team)) out.team_id = team
  const owner = params.get('owner')
  if (owner && (owner === 'current_user' || UUID.test(owner))) out.owner = owner
  const entity = params.get('entity')
  if (entity && UUID.test(entity)) out.legal_entity_id = entity
  const [kind, id] = (params.get('record') ?? '').split(':')
  if ((KINDS as readonly string[]).includes(kind ?? '') && UUID.test(id ?? '')) out.record = { kind: kind as (typeof KINDS)[number], id: id! }
  return out
}

export function filterToParams(f: DashboardFilter, params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params)
  for (const k of FILTER_PARAMS) next.delete(k)
  if (f.period) next.set('period', 'from' in f.period ? `${f.period.from}..${f.period.to}` : `${f.period.unit}:${f.period.offset}`)
  if (f.team_id) next.set('team', f.team_id)
  if (f.owner) next.set('owner', f.owner)
  if (f.legal_entity_id) next.set('entity', f.legal_entity_id)
  if (f.record) next.set('record', `${f.record.kind}:${f.record.id}`)
  // Prázdný filtr se zapíše jako období bez hodnoty, aby se odlišil od uloženého filtru.
  if (!FILTER_PARAMS.some((k) => next.has(k))) next.set('period', '')
  return next
}

// Kolik komponent spouští naráz jeden dashboard. Úloha čeká ve frontě, uvolněné místo dostane přímo první čekající,
// takže naráz nikdy neběží víc úloh než max.
export function createLimiter(max: number) {
  let active = 0
  const queue: (() => void)[] = []
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => queue.push(resolve))
    else active++
    try {
      return await fn()
    } finally {
      const next = queue.shift()
      if (next) next()
      else active--
    }
  }
}
