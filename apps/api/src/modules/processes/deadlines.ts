import type { Db, Tx } from '../../platform/db.js'
import { deadlineAt, type DeadlineCalendar, type TimeBasis } from '../../platform/business-time.js'
import { userTimeZone } from '../../platform/users.js'
import { legalEntityCalendar } from '../core/index.js'

// Lhůty podprocesů v pracovním čase (ADR-178). Základ lhůty je politika process_sla_time_basis zachycená
// v policy_snapshot při spuštění a kalendář je snapshot kalendáře subjektu rodiče v deadline_calendar. Obojí drží
// podproces po celou dobu běhu, takže změna politiky ani kalendáře běžící podproces nezmění (ADR-62, ADR-74).
// Podproces spuštěný před ADR-178 politiku ve snapshotu nemá a počítá dál skutečné hodiny.

type DeadlineSource = { policy_snapshot: unknown; deadline_calendar: unknown }

const basisOf = (snapshot: unknown): TimeBasis => ((snapshot as Record<string, unknown> | null)?.process_sla_time_basis as TimeBasis | undefined) ?? 'elapsed'

// Snapshot kalendáře při spuštění. Se základem elapsed se kalendář neukládá.
export async function deadlineCalendarFor(db: Db | Tx, snapshot: Record<string, unknown>, legalEntityId: string): Promise<DeadlineCalendar | null> {
  return basisOf(snapshot) === 'elapsed' ? null : legalEntityCalendar(db, legalEntityId)
}

// Konec lhůty fáze nebo úrovně schválení od okamžiku now. Pracovní den a pracovní doba se vyhodnotí v pásmu přiděleného
// řešitele nebo schvalovatele, ve frontě role a bez volby pásma v pásmu subjektu ze snapshotu kalendáře.
export async function stageDue(db: Db | Tx, source: DeadlineSource, hours: number | null | undefined, assigneeId: string | null, now = new Date()): Promise<Date | null> {
  if (!hours) return null
  const basis = basisOf(source.policy_snapshot)
  const calendar = (source.deadline_calendar as DeadlineCalendar | null) ?? null
  const zone = basis !== 'elapsed' && assigneeId ? await userTimeZone(db, assigneeId) : null
  return deadlineAt(now, hours, basis, calendar, zone)
}
