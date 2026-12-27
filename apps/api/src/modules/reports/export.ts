import type { HandlerResult, RequestContext } from '../../platform/modules.js'
import { msg, ProblemError, problems, type Msg, type Translate } from '../../platform/problem.js'
import type { CatalogEntity } from '../../platform/reports.js'
import { effectiveTimeZone } from '../org/index.js'
import type { CheckedDefinition, Definition } from './definition.js'
import { evaluate, type EvalSources } from './evaluate.js'
import { toCsv, toXlsx, type ExportCell, type ExportTable } from './export-file.js'

// Export uloženého reportu (ADR-193). Soubor vzniká z téhož vyhodnocení jako spuštění, s oprávněními a rozsahem dat
// exportujícího, a vrací se přímo v odpovědi. Nikde se neukládá, takže nevzniká další kopie osobních údajů mimo výmaz
// (ADR-59) ani odkaz, který by šel předat dál bez přihlášení. Export nese jen datové řádky: mezisoučty a celkový součet
// by rozbily strojové zpracování CSV a v XLSX si je uživatel spočítá sám.

export const EXPORT = 'crm:reports:export'
export const EXPORT_PERSONAL = 'crm:reports:export_personal'
// Odkazy, jejichž popisek je jméno osoby. Export takového sloupce je export osobních údajů stejně jako pole personal.
const PERSONAL_REFS = ['contact', 'lead']
const QUOTA_KEY = 'in:exportReport'

const MIME = { csv: 'text/csv; charset=utf-8', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } as const
type Format = keyof typeof MIME

type Column = { key: string; role: 'field' | 'group' | 'aggregate'; field: string | null; function: string | null; period: string | null; type: string; ref: string | null; personal: boolean }
type Cell = null | string | number | boolean | { amount: string; currency: string } | { id: string; label: string | null; label_translations?: Record<string, string>; anonymized?: boolean; restricted?: boolean }
type Result = { entity: string; columns: Column[]; rows: { cells: Cell[] }[]; today: string }

// Sloupce a seskupení s osobním údajem. Filtry se nepočítají, protože export hodnotu filtru neobsahuje.
export function personalFields(entity: CatalogEntity, def: Definition): string[] {
  const keys = [...(def.columns ?? []), ...(def.groupings ?? []).map((g) => g.field)]
  return keys.filter((k) => {
    const f = entity.fields.get(k)!
    return f.personal || ((f.type === 'ref' || f.type === 'user') && PERSONAL_REFS.includes(f.ref ?? ''))
  })
}

const isRef = (c: Cell): c is Extract<Cell, { id: string }> => typeof c === 'object' && c !== null && 'id' in c
const isMoney = (c: Cell): c is { amount: string; currency: string } => typeof c === 'object' && c !== null && 'amount' in c

function localizedLabel(label: string, translations: Record<string, string> | undefined, locale: string) {
  if (!translations) return label
  return translations[locale] ?? translations[locale.split('-')[0]!] ?? label
}

// Tabulka exportu z výsledku. Částka má dva sloupce, hodnotu a měnu, aby zůstala číslem. Popisky polí, výčtů a značek
// jsou tytéž klíče katalogu textů jako na obrazovce, přeložené do jazyka exportujícího.
export function exportTable(result: Result, name: string, t: Translate, locale: string): ExportTable {
  const tr = (key: string, params?: Record<string, unknown>) => t(msg(key, params) as Msg)
  const fieldLabel = (key: string) => tr(`reports.field.${result.entity}.${key}`)
  const header: string[] = []
  const money = result.columns.map((c) => c.type === 'money')
  result.columns.forEach((c, i) => {
    let label: string
    if (c.role === 'aggregate') label = c.function === 'count' ? tr('reports.fn_count') : tr('reports.column_aggregate', { function: c.function ?? '', field: fieldLabel(c.field ?? '') })
    else if (c.role === 'group' && c.period) label = tr('reports.column_period', { field: fieldLabel(c.field ?? ''), period: c.period })
    else label = fieldLabel(c.field ?? c.key)
    header.push(label)
    if (money[i]) header.push(tr('api.reports.export_mena', { column: label }))
  })
  const text = (v: string): ExportCell => ({ t: 'text', v })
  const cell = (c: Column, v: Cell): ExportCell => {
    if (v === null || v === undefined) return null
    if (isRef(v)) {
      if (v.anonymized) return text(tr('common.anonymized'))
      if (v.restricted) return text(tr('reports.restricted'))
      return v.label === null || v.label === undefined ? null : text(localizedLabel(v.label, v.label_translations, locale))
    }
    switch (c.type) {
      case 'count':
        return { t: 'number', v: String(v), fmt: 'integer' }
      case 'number':
        return { t: 'number', v: String(v), fmt: 'decimal' }
      case 'date':
      case 'period':
        return { t: 'date', v: String(v) }
      case 'datetime':
        return { t: 'datetime', v: String(v) }
      case 'boolean':
        return { t: 'bool', v: v === true }
      case 'enum':
        return text(tr(`reports.enum.${result.entity}.${c.field}`, { value: String(v) }))
      // Vícenásobný číselník jako kódy voleb oddělené čárkou, buňka zůstává textem (ADR-206).
      case 'multi_enum':
        return Array.isArray(v) ? text(v.join(', ')) : null
      default:
        // Příjmení po výmazu nese značku, export ji nahradí přeloženým textem (ADR-186).
        if (c.personal && v === 'anonymized') return text(tr('common.anonymized'))
        return text(String(v))
    }
  }
  // Řádky se převádějí až při zápisu souboru, aby v paměti nebyla druhá kopie výsledku.
  function* rows(): Generator<ExportCell[]> {
    for (const r of result.rows) {
      yield r.cells.flatMap((v, i) => {
        const c = result.columns[i]!
        if (!money[i]) return [cell(c, v)]
        return isMoney(v) ? [{ t: 'number', v: v.amount, fmt: 'money' } as ExportCell, text(v.currency)] : [null, null]
      })
    }
  }
  return { sheetName: name, header, rows: { [Symbol.iterator]: rows } }
}

// Název souboru podle názvu reportu a dne exportu. ASCII náhrada pro starší klienty, plný název ve filename*.
export function contentDisposition(name: string, today: string, format: Format): string {
  const base = `${name}-${today}.${format}`.replace(/[\u0000-\u001F\u007F"\\/]/g, '_')
  const ascii = base.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7E]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`
}

export async function exportReport(ctx: RequestContext, deps: EvalSources, input: { reportId: string; name: string; checked: CheckedDefinition; format: Format }): Promise<HandlerResult> {
  const { checked, format } = input
  // Sloupec s osobním údajem vyžaduje citlivé oprávnění, protože export osobní údaje hromadně vynáší z CRM.
  if (personalFields(checked.entity, checked.def).length && !ctx.principal.has(EXPORT_PERSONAL)) throw problems.forbidden([EXPORT_PERSONAL])
  // Denní strop exportů (ADR-163). Počítá se každý export, který prošel kontrolami, i ten, který pak skončí chybou
  // vyhodnocení, stejně jako u plného těla e-mailu. Čítač se zvýší ve vlastní krátké transakci, aby jeho řádek nebyl
  // zamčený po celou dobu vyhodnocení a odmítnutí šlo zapsat do auditu (export nemá klíč idempotence a nic nemění).
  const limit = await ctx.policies.get<number>('report_export_daily_limit_per_user')
  const daily = await ctx.dailyQuota.consumeOwn({ key: QUOTA_KEY, subject: ctx.principal.id, limit })
  if (!daily.allowed) await ctx.dailyQuota.reject(daily, { actorId: ctx.principal.id, operationId: ctx.op.operationId, correlationId: ctx.correlationId })
  const maxRows = await ctx.policies.get<number>('report_export_max_rows')
  const personal = personalFields(checked.entity, checked.def).length > 0
  const res = await evaluate(ctx, deps, {
    checked,
    limit: undefined,
    reportId: input.reportId,
    maxRows,
    audit: { action: 'report.exported', fields: (rows) => [`format:${format}`, ...(rows === null ? [] : [`rows:${rows}`]), `personal:${personal}`] },
    overflow: () => new ProblemError(422, 'export-row-limit', msg('api.reports.export_prilis_radku', { max: maxRows })),
  })
  if (res.status !== 200) return res
  const result = res.body as Result
  const locale = await ctx.localization.locale(ctx.principal.id)
  const t = await ctx.localization.translator(locale)
  const table = exportTable(result, input.name, t, locale)
  const body = format === 'csv' ? toCsv(table) : await toXlsx(table, { locale, timeZone: (await effectiveTimeZone(ctx, deps.ports, ctx.principal.id)).effective_time_zone })
  return {
    status: 200,
    body,
    headers: {
      'Content-Type': MIME[format],
      'Content-Disposition': contentDisposition(input.name, result.today, format),
      'Cache-Control': 'no-store',
      'X-Report-Row-Count': String(result.rows.length),
      'X-Content-Type-Options': 'nosniff',
    },
  }
}
