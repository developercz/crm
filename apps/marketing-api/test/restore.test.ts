import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { journalValidators } from '../src/platform/journal.js'
import { replayJournals } from '../src/restore.js'
import { ALLOWED_ORIGIN, createTestEnv, JOURNAL_SCHEMA_DIR, seedForm, solvePow, TENANT, type TestEnv } from './helpers.js'

// Obnova ze zálohy: odesílání zůstane blokované, dokud se nepřehrají deníky výmazů a souhlasů (ADR-225 bod 5, ADR-243).
describe('obnova ze zálohy', () => {
  let env: TestEnv
  let pub: FastifyInstance
  const envs: TestEnv[] = []
  const validators = journalValidators(JOURNAL_SCHEMA_DIR)

  beforeEach(async () => {
    env = await createTestEnv()
    envs.push(env)
    pub = await env.app('public')
    await seedForm(env)
    await env.tx((tx) => tx.insertInto('settings.policies').values([{ tenant_id: TENANT, key: 'form_min_fill_seconds', value: '0', changed_by: null }, { tenant_id: TENANT, key: 'form_pow_difficulty', value: '8', changed_by: null }]).execute())
  })
  afterAll(async () => {
    for (const e of envs) await e.dispose()
  })

  const subscribeConfirmed = async (email: string) => {
    const key = env.keys.formKey(TENANT, (await env.tx((tx) => tx.selectFrom('forms.forms').select('id').executeTakeFirstOrThrow())).id)
    const c = (await pub.inject({ method: 'GET', url: `/v1/public/forms/${key}/challenge`, headers: { origin: ALLOWED_ORIGIN } })).json()
    await pub.inject({ method: 'POST', url: `/v1/public/forms/${key}/submissions`, headers: { origin: ALLOWED_ORIGIN, 'content-type': 'application/json' }, payload: { email, purposes: ['newsletter'], token: c.token, pow: solvePow(c.token, c.pow_difficulty) } })
    await env.drain()
    const token = decodeURIComponent(/token=([^\s"]+)/.exec(env.transport.sent.at(-1)!.text)![1]!)
    await pub.inject({ method: 'POST', url: '/v1/public/confirm', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `token=${encodeURIComponent(token)}` })
    return (await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id
  }
  const stateOf = async (id: string) => (await env.tx((tx) => tx.selectFrom('consent.states').select('state').where('subscriber_id', '=', id).executeTakeFirstOrThrow())).state

  it('odhlášení po bodu obnovy se po obnově znovu uplatní dřív, než se zapne odesílání', async () => {
    const sub = await subscribeConfirmed('obnova@example.com')
    const restorePoint = new Date(Date.now() - 1)
    const unsub = env.keys.sign(TENANT, { k: 'unsub', s: sub })
    await pub.inject({ method: 'POST', url: `/v1/public/unsubscribe?token=${encodeURIComponent(unsub)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' })
    expect(await stateOf(sub)).toBe('withdrawn')
    // Obnova ze zálohy pořízené před odhlášením: databáze má zase souhlas udělený.
    await env.admin.query(`UPDATE consent.states SET state = 'granted'`)
    const summary = await replayJournals({
      db: env.db,
      registry: env.registry,
      readers: env.journals,
      validators,
      since: restorePoint,
      openSending: true,
    })
    expect(summary.consent).toEqual({ applied: 1 })
    expect(await stateOf(sub)).toBe('withdrawn')
    expect(await env.tx((tx) => env.registry.ports.delivery.sendingOpen(tx))).toBe(true)
    const replayed = await env.tx((tx) => tx.selectFrom('consent.evidence').select(['action', 'channel']).where('channel', '=', 'journal_replay').execute())
    expect(replayed).toEqual([{ action: 'unsubscribe', channel: 'journal_replay' }])
    // Opakovaný běh nic nezdvojí.
    const again = await replayJournals({ db: env.db, registry: env.registry, readers: env.journals, validators, since: restorePoint, openSending: true })
    expect(again.consent).toEqual({ already_applied: 1 })
  })

  it('udělení z deníku se nepřehrává a položka před bodem obnovy se přeskočí', async () => {
    await subscribeConfirmed('grant@example.com')
    const summary = await replayJournals({ db: env.db, registry: env.registry, readers: env.journals, validators, since: new Date(Date.now() - 60_000), openSending: true })
    expect(summary.consent).toEqual({ skipped: 1 })
    const later = await replayJournals({ db: env.db, registry: env.registry, readers: env.journals, validators, since: new Date(Date.now() + 60_000), openSending: true })
    expect(later.consent).toEqual({})
  })

  it('výmaz po bodu obnovy se po obnově zopakuje včetně potlačení', async () => {
    const sub = await subscribeConfirmed('vymazany@example.com')
    const restorePoint = new Date(Date.now() - 1)
    const hash = env.keys.emailHash(TENANT, 'vymazany@example.com')
    await env.tx((tx) => env.registry.ports.privacy.erase(tx, { requestId: 'e2000000-0000-4000-8000-000000000001', subscriberIds: [sub], extraHashes: [], crmRecords: [], crmRecordsDeleted: 0 }))
    // Obnova vrátí odběratele s adresou a bez potlačení.
    await env.admin.query(`UPDATE audience.subscribers SET email = 'vymazany@example.com', email_hash = $1, status = 'active', erased_at = NULL WHERE id = $2`, [hash, sub])
    await env.admin.query('DELETE FROM delivery.suppressions')
    await env.admin.query('DELETE FROM privacy.erasures')
    const summary = await replayJournals({ db: env.db, registry: env.registry, readers: env.journals, validators, since: restorePoint, openSending: true })
    expect(summary.erasure).toEqual({ applied: 1 })
    expect((await env.tx((tx) => tx.selectFrom('audience.subscribers').select(['email', 'status']).where('id', '=', sub).executeTakeFirstOrThrow()))).toEqual({ email: null, status: 'erased' })
    expect(await env.tx((tx) => env.registry.ports.delivery.isSuppressed(tx, hash))).toBe(true)
  })

  it('neplatná položka deníku běh zastaví a odesílání zůstane blokované', async () => {
    await subscribeConfirmed('neplatna@example.com')
    const key = [...env.journals.consent.objects.keys()][0]!
    env.journals.consent.objects.set(key, Buffer.from(JSON.stringify({ schema_version: 1, tenant_id: TENANT })))
    await expect(replayJournals({ db: env.db, registry: env.registry, readers: env.journals, validators, since: new Date(Date.now() - 60_000), openSending: true })).rejects.toThrow(/neodpovídá schématu/)
    expect(await env.tx((tx) => env.registry.ports.delivery.sendingOpen(tx))).toBe(false)
  })
})
