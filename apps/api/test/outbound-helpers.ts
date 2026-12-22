import { OutboundGateway, type OutboundDeps } from '../src/platform/outbound.js'
import { contract } from './helpers.js'

// Brána odchozích volání pro testy adaptérů bez Redisu (ADR-163). Čekání se nezdržuje: sleep zapíše dobu do slept
// a posune hodiny brány, takže sdílené čekání po 429 skončí stejně jako ve skutečném čase.
export function testGateway(opts: { slept?: number[]; policies?: Record<string, unknown>; deps?: Partial<OutboundDeps> } = {}) {
  let clock = Date.now()
  const sleep = async (ms: number) => {
    opts.slept?.push(ms)
    clock += ms
  }
  const values = opts.policies ?? {}
  const policies = { get: async <T,>(key: string) => (key in values ? values[key] : contract.policyDefault(key)) as T }
  const gateway = new OutboundGateway({ store: null, policies, maxReplicas: 1, sleep, now: () => clock, ...opts.deps })
  return { gateway, sleep, now: () => clock }
}
