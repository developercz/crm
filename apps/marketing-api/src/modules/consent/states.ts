import { randomUUID } from 'node:crypto'
import type { TenantTx } from '../../platform/db.js'
import { JournalRejected, type Journals } from '../../platform/journal.js'
import type { Metrics } from '../../platform/metrics.js'
import { problems } from '../../platform/problem.js'
import type { Subscriber } from '../audience/index.js'
import type { Purpose } from './purposes.js'

// Stav souhlasu a neměnné důkazy (ADR-227 bod 1 a 2). Udělení, odvolání, odhlášení a námitka se zapíšou do deníku
// souhlasů dřív, než transakce skončí. Selhání deníku změnu zruší, aby se po obnově ze zálohy neztratila (ADR-243).

export type State = 'none' | 'pending' | 'granted' | 'withdrawn' | 'objected'
export type Action = 'request' | 'grant' | 'withdraw' | 'unsubscribe' | 'object'
export type Channel = 'form' | 'double_opt_in' | 'preference_center' | 'one_click' | 'admin' | 'complaint' | 'erasure' | 'journal_replay'

export type Change = {
  subscriber: Subscriber
  purpose: Purpose
  action: Action
  channel: Channel
  locale: string
  formId?: string | null
  doiRequestId?: string | null
  doiConfirmedAt?: Date | null
  actorId?: string | null
}

export async function currentStates(tx: TenantTx, subscriberId: string): Promise<Map<string, { state: State; version: number | null; changedAt: Date }>> {
  const rows = await tx.selectFrom('consent.states').select(['purpose_id', 'state', 'purpose_version', 'changed_at']).where('subscriber_id', '=', subscriberId).execute()
  return new Map(rows.map((r) => [r.purpose_id, { state: r.state as State, version: r.purpose_version, changedAt: r.changed_at }]))
}

// Stav po akci podle právního základu. U výjimky pro vlastní zákazníky je odhlášení námitkou (§ 7 odst. 3 zákona 480/2004 Sb.).
export function nextState(current: State, action: Action, basis: Purpose['legalBasis']): State | null {
  switch (action) {
    case 'request':
      return current === 'granted' ? null : 'pending'
    case 'grant':
      return current === 'granted' ? null : 'granted'
    case 'withdraw':
    case 'unsubscribe':
      if (basis === 'customer_exemption') return current === 'objected' ? null : 'objected'
      return current === 'granted' || current === 'pending' ? 'withdrawn' : null
    case 'object':
      return current === 'objected' ? null : 'objected'
  }
}

export type StateWriter = (tx: TenantTx, change: Change) => Promise<State | null>

// onTrackingEnded se zavolá v transakci změny, když odběratel ztratí udělený souhlas s účelem typu tracking (ADR-295).
export function stateWriter(deps: { journals: Journals; metrics: Metrics | null; onTrackingEnded?: (tx: TenantTx, subscriberId: string) => Promise<void> }): StateWriter {
  return async (tx, c) => {
    // Vymazaný odběratel nemá adresu ani otisk a souhlas se mu nemění.
    if (c.subscriber.status === 'erased' || !c.subscriber.emailHash) return null
    const states = await currentStates(tx, c.subscriber.id)
    const current = states.get(c.purpose.id)?.state ?? 'none'
    const after = nextState(current, c.action, c.purpose.legalBasis)
    if (after === null) return null
    const occurredAt = new Date()
    const evidenceId = randomUUID()
    const journaled = c.action !== 'request'
    const journalEntryId = journaled ? randomUUID() : null
    await tx
      .insertInto('consent.states')
      .values({ tenant_id: tx.tenantId, subscriber_id: c.subscriber.id, purpose_id: c.purpose.id, state: after, purpose_version: c.purpose.currentVersion, changed_at: occurredAt })
      .onConflict((oc) => oc.columns(['tenant_id', 'subscriber_id', 'purpose_id']).doUpdateSet({ state: after, purpose_version: c.purpose.currentVersion, changed_at: occurredAt }))
      .execute()
    const action = after === 'objected' && c.action !== 'unsubscribe' ? 'object' : c.action
    await tx
      .insertInto('consent.evidence')
      .values({
        tenant_id: tx.tenantId,
        id: evidenceId,
        subscriber_id: c.subscriber.id,
        purpose_id: c.purpose.id,
        purpose_key: c.purpose.key,
        action,
        state_after: after,
        purpose_version: c.purpose.currentVersion,
        locale: c.locale,
        channel: c.channel,
        form_id: c.formId ?? null,
        doi_request_id: c.doiRequestId ?? null,
        doi_confirmed_at: c.doiConfirmedAt ?? null,
        actor_id: c.actorId ?? null,
        journal_entry_id: journalEntryId,
        occurred_at: occurredAt,
      })
      .execute()
    if (journaled && c.channel !== 'journal_replay') {
      try {
        await deps.journals.write('consent', {
          schema_version: 1,
          entry_id: journalEntryId!,
          tenant_id: tx.tenantId,
          occurred_at: occurredAt.toISOString(),
          action: action as 'grant' | 'withdraw' | 'unsubscribe' | 'object',
          channel: c.channel,
          subscriber_id: c.subscriber.id,
          email_hash: c.subscriber.emailHash.toString('hex'),
          purpose_key: c.purpose.key,
          purpose_version: c.purpose.currentVersion,
          evidence_id: evidenceId,
        })
      } catch (e) {
        if (e instanceof JournalRejected) throw problems.journalUnavailable()
        throw e
      }
    }
    deps.metrics?.consentChanges.inc({ action, channel: c.channel })
    if (c.purpose.type === 'tracking' && current === 'granted' && after !== 'granted') await deps.onTrackingEnded?.(tx, c.subscriber.id)
    return after
  }
}
