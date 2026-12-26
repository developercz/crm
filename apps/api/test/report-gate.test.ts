import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReportGate } from '../src/modules/reports/admission.js'
import { ProblemError } from '../src/platform/problem.js'

// Brána souběhu vyhodnocení reportů v podu (ADR-191) bez databáze, s řízeným časem.
describe('brána souběhu reportů (ADR-191)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('pustí nejvýš velikost poolu a jednomu uživateli o jedno méně, druhý uživatel předběhne čekajícího prvního', async () => {
    const outcomes: string[] = []
    const gate = new ReportGate(3, { reportAdmission: (o) => outcomes.push(o), reportsRunning: () => {} })
    expect(gate.userLimit).toBe(2)
    const a1 = await gate.acquire('a', 1000)
    const a2 = await gate.acquire('a', 1000)
    let a3: (() => void) | null = null
    void gate.acquire('a', 1000).then((r) => (a3 = r))
    // Uživatel a má svůj strop, uživatel b dostane poslední místo poolu hned.
    const b1 = await gate.acquire('b', 1000)
    let b2: (() => void) | null = null
    void gate.acquire('b', 1000).then((r) => (b2 = r))
    await Promise.resolve()
    expect(a3).toBeNull()
    expect(b2).toBeNull()
    a1()
    await Promise.resolve()
    // Uvolněné místo dostane první čekající v pořadí příchodu, který svůj strop nemá.
    expect(a3).not.toBeNull()
    expect(b2).toBeNull()
    a2()
    await Promise.resolve()
    expect(b2).not.toBeNull()
    expect(gate.peak).toBe(2)
    b1()
    a3!()
    b2!()
    expect(outcomes).toEqual(['immediate', 'immediate', 'immediate', 'queued', 'queued'])
  })

  it('pool s jedním spojením pustí i jednoho uživatele a nový požadavek nepředběhne čekající', async () => {
    const gate = new ReportGate(1)
    expect(gate.userLimit).toBe(1)
    const first = await gate.acquire('a', 1000)
    const order: string[] = []
    void gate.acquire('b', 1000).then((r) => {
      order.push('b')
      r()
    })
    first()
    void gate.acquire('c', 1000).then((r) => {
      order.push('c')
      r()
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(order).toEqual(['b', 'c'])
  })

  it('po vypršení čekání odmítne 429 rate-limited s Retry-After a frontu vyčistí', async () => {
    vi.useFakeTimers()
    const outcomes: string[] = []
    const gate = new ReportGate(2, { reportAdmission: (o) => outcomes.push(o), reportsRunning: () => {} })
    const held = await gate.acquire('a', 2500)
    const waiting = gate.acquire('a', 2500)
    const caught = waiting.catch((e: unknown) => e)
    vi.advanceTimersByTime(2500)
    const err = (await caught) as ProblemError
    expect(err).toBeInstanceOf(ProblemError)
    expect(err.status).toBe(429)
    expect(err.headers).toEqual({ 'Retry-After': '3' })
    expect(outcomes).toEqual(['immediate', 'rejected'])
    held()
    // Uvolnění po odmítnutí nikoho nepustí a další požadavek projde hned.
    const next = await gate.acquire('a', 2500)
    next()
    next()
    expect(outcomes.at(-1)).toBe('immediate')
  })
})
