import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { generateKeyPairSync, randomBytes, verify } from 'node:crypto'

// Falešný server Salesforce podle dokumentace developer.salesforce.com a help.salesforce.com ověřené 21. 12. 2026:
// koncový bod tokenu s tokem JWT bearer (grant_type urn:ietf:params:oauth:grant-type:jwt-bearer, assertion podepsané RS256
// s iss, sub, aud a exp, odpověď access_token a instance_url bez obnovovacího tokenu), REST dotaz /query se stránkováním
// přes nextRecordsUrl, prostředek limitů s DailyApiRequests Max a Remaining, describe objektu, Bulk API 2.0 úloha dotazu
// (POST /jobs/query s operation, query a contentType CSV, stavy UploadComplete, InProgress, JobComplete, Failed, Aborted),
// výsledky CSV po částech s parametry locator a maxRecords a hlavičkami Sforce-Locator (řetězec null na konci)
// a Sforce-NumberOfRecords, hlavička Sforce-Limit-Info api-usage, chyby jako pole s errorCode a message, vyčerpaný denní
// limit 403 s REQUEST_LIMIT_EXCEEDED. Klauzuli WHERE vyhodnocuje jen v rozsahu, který adaptér používá. Skutečné API se nevolá.

export type FakeRow = Record<string, string | number | boolean | null>
export type Scripted = { pathIncludes: string; method?: string; status: number; body?: unknown; headers?: Record<string, string> }
export type FakeJob = { id: string; object: string; operation: string; query: string; fields: string[]; rows: FakeRow[]; states: string[] }

export type FakeSalesforce = {
  url: string
  clientId: string
  username: string
  privateKey: string
  orgId: string
  version: string
  currency: string
  objects: Record<string, FakeRow[]>
  describe: Record<string, string[]>
  stages: { ApiName: string; MasterLabel: string; IsActive: boolean; IsClosed: boolean; IsWon: boolean; DefaultProbability: number | null }[]
  leadStatuses: { ApiName: string; MasterLabel: string; IsConverted: boolean }[]
  users: { Id: string; Name: string; Email: string | null; IsActive: boolean }[]
  queues: { Id: string; Name: string; Email: string | null }[]
  // Velikost části výsledků Bulk API a stránky REST dotazu, menší z ní a maxRecords.
  pageSize: number
  // Stavy, kterými projde další založená úloha před JobComplete, například ['InProgress'] nebo ['InProgress', 'Failed'].
  nextJobStates: string[]
  jobs: Map<string, FakeJob>
  limits: { max: number; remaining: number }
  tokensIssued: number
  // Platný přístupový token. Změnou se dá nasimulovat vypršení.
  accessToken: string
  scripted: Scripted[]
  requests: { method: string; path: string; query: Record<string, string>; authorization: string | undefined; body: string }[]
  onRequest: ((method: string, path: string) => void) | null
  close(): Promise<void>
}

// ---------- vyhodnocení WHERE ----------
type Token = { t: 'id' | 'op' | 'lit' | 'lp' | 'rp' | 'and' | 'or'; v: string }
function tokenize(s: string): Token[] {
  const out: Token[] = []
  const re = /\s*(?:(\()|(\))|(>=|<=|!=|=|<|>)|('(?:[^'\\]|\\.)*')|([A-Za-z_][A-Za-z0-9_]*)|(\d{4}-\d{2}-\d{2}(?:T[0-9:.]+Z)?|-?\d+(?:\.\d+)?))/y
  let m: RegExpExecArray | null
  while (re.lastIndex < s.length && (m = re.exec(s))) {
    if (m[1]) out.push({ t: 'lp', v: '(' })
    else if (m[2]) out.push({ t: 'rp', v: ')' })
    else if (m[3]) out.push({ t: 'op', v: m[3] })
    else if (m[4]) out.push({ t: 'lit', v: m[4].slice(1, -1) })
    else if (m[5]) {
      const u = m[5].toUpperCase()
      if (u === 'AND') out.push({ t: 'and', v: u })
      else if (u === 'OR') out.push({ t: 'or', v: u })
      else if (['TRUE', 'FALSE', 'NULL'].includes(u)) out.push({ t: 'lit', v: u.toLowerCase() === 'null' ? '\u0000null' : u.toLowerCase() })
      else out.push({ t: 'id', v: m[5] })
    } else out.push({ t: 'lit', v: m[6]! })
    if (re.lastIndex === s.length) break
  }
  if (re.lastIndex !== s.length && s.slice(re.lastIndex).trim()) throw new Error(`nepodporovaný SOQL: ${s}`)
  return out
}
function compileWhere(where: string | undefined): (r: FakeRow) => boolean {
  if (!where) return () => true
  const tokens = tokenize(where)
  let i = 0
  const value = (r: FakeRow, f: string) => {
    const v = r[f]
    return v === undefined || v === null ? null : String(v)
  }
  const factor = (): ((r: FakeRow) => boolean) => {
    const t = tokens[i++]!
    if (t.t === 'lp') {
      const e = expr()
      if (tokens[i++]?.t !== 'rp') throw new Error('chybí závorka')
      return e
    }
    if (t.t !== 'id') throw new Error(`čekal se název pole v ${where}`)
    const op = tokens[i++]!.v
    const lit = tokens[i++]!.v
    return (r) => {
      const v = value(r, t.v)
      if (lit === '\u0000null') return op === '=' ? v === null : v !== null
      if (v === null) return false
      // Datum zdroje porovnané s literálem data nebo času porovnává řetězce ve tvaru ISO.
      const a = v.length > 10 && lit.length === 10 ? v.slice(0, 10) : v
      switch (op) {
        case '=':
          return a === lit
        case '!=':
          return a !== lit
        case '>=':
          return a >= lit
        case '<=':
          return a <= lit
        case '>':
          return a > lit
        default:
          return a < lit
      }
    }
  }
  const term = () => {
    let f = factor()
    while (tokens[i]?.t === 'and') {
      i++
      const a = f
      const b = factor()
      f = (r) => a(r) && b(r)
    }
    return f
  }
  const expr = (): ((r: FakeRow) => boolean) => {
    let f = term()
    while (tokens[i]?.t === 'or') {
      i++
      const a = f
      const b = term()
      f = (r) => a(r) || b(r)
    }
    return f
  }
  const e = expr()
  if (i !== tokens.length) throw new Error(`nepřečtený zbytek SOQL v ${where}`)
  return e
}
export function parseSoql(soql: string): { fields: string[]; object: string; where: (r: FakeRow) => boolean } {
  const m = /^SELECT (.+?) FROM ([A-Za-z0-9_]+)(?: WHERE (.+?))?(?: ORDER BY [A-Za-z0-9_]+)?$/.exec(soql)
  if (!m) throw new Error(`nepodporovaný SOQL: ${soql}`)
  return { fields: m[1]!.split(',').map((f) => f.trim()), object: m[2]!, where: compileWhere(m[3]) }
}

const csvValue = (v: FakeRow[string] | undefined) => (v === null || v === undefined ? '' : `"${String(v).replaceAll('"', '""')}"`)

export async function startFakeSalesforce(init: Partial<Pick<FakeSalesforce, 'objects' | 'stages' | 'leadStatuses' | 'users' | 'queues' | 'pageSize' | 'describe'>> = {}): Promise<FakeSalesforce> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const state: Omit<FakeSalesforce, 'url' | 'close'> = {
    clientId: '3MVG9fakeClientId',
    username: 'import@firma.example',
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    orgId: '00D5g000004fAkEEAU',
    version: '68.0',
    currency: 'CZK',
    objects: init.objects ?? {},
    describe: init.describe ?? {
      Account: ['Id', 'Name', 'OwnerId'],
      Contact: ['Id', 'FirstName', 'LastName', 'Email', 'Phone', 'MobilePhone', 'AccountId', 'OwnerId'],
      Opportunity: ['Id', 'Name', 'Amount', 'CloseDate', 'StageName', 'IsClosed', 'IsWon', 'AccountId', 'OwnerId'],
      Lead: ['Id', 'FirstName', 'LastName', 'Company', 'Email', 'Phone', 'MobilePhone', 'Status', 'OwnerId', 'IsConverted', 'ConvertedContactId', 'ConvertedAccountId', 'ConvertedOpportunityId'],
    },
    stages: init.stages ?? [],
    leadStatuses: init.leadStatuses ?? [],
    users: init.users ?? [],
    queues: init.queues ?? [],
    pageSize: init.pageSize ?? 2000,
    nextJobStates: [],
    jobs: new Map(),
    limits: { max: 100000, remaining: 90000 },
    tokensIssued: 0,
    accessToken: `00D!${randomBytes(12).toString('hex')}`,
    scripted: [],
    requests: [],
    onRequest: null,
  }
  let url = ''
  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const isText = typeof body === 'string'
    res.writeHead(status, { 'Content-Type': isText ? 'text/csv' : 'application/json', 'Sforce-Limit-Info': `api-usage=${state.limits.max - state.limits.remaining}/${state.limits.max}`, ...headers })
    res.end(body === undefined ? '' : isText ? body : JSON.stringify(body))
  }
  const error = (res: ServerResponse, status: number, errorCode: string) => send(res, status, [{ message: `fake ${errorCode}`, errorCode }])
  const data = `/services/data/v${state.version}`

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const u = new URL(req.url ?? '/', 'http://localhost')
      const query = Object.fromEntries(u.searchParams)
      const method = req.method ?? 'GET'
      state.requests.push({ method, path: u.pathname, query, authorization: req.headers.authorization, body })
      state.onRequest?.(method, u.pathname)
      const scripted = state.scripted.findIndex((s) => u.pathname.includes(s.pathIncludes) && (!s.method || s.method === method))
      if (scripted >= 0) {
        const s = state.scripted.splice(scripted, 1)[0]!
        return send(res, s.status, s.body, s.headers)
      }
      if (u.pathname === '/services/oauth2/token' && method === 'POST') {
        const form = new URLSearchParams(body)
        if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') return send(res, 400, { error: 'unsupported_grant_type', error_description: 'grant type not supported' })
        const parts = (form.get('assertion') ?? '').split('.')
        const invalid = () => send(res, 400, { error: 'invalid_grant', error_description: 'invalid assertion' })
        if (parts.length !== 3) return invalid()
        const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString())
        const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString())
        const ok = header.alg === 'RS256' && verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2]!, 'base64url'))
        if (!ok || claims.iss !== state.clientId || claims.sub !== state.username || claims.aud !== 'https://login.salesforce.com' || claims.exp < Date.now() / 1000 - 180) return invalid()
        state.tokensIssued++
        return send(res, 200, { access_token: state.accessToken, scope: 'api', instance_url: url, id: `https://login.salesforce.com/id/${state.orgId}/005000000000001AAA`, token_type: 'Bearer', issued_at: String(Date.now()) })
      }
      if (req.headers.authorization !== `Bearer ${state.accessToken}`) return error(res, 401, 'INVALID_SESSION_ID')
      if (state.limits.remaining <= 0) return error(res, 403, 'REQUEST_LIMIT_EXCEEDED')
      state.limits.remaining--
      if (u.pathname === `${data}/limits`) return send(res, 200, { DailyApiRequests: { Max: state.limits.max, Remaining: state.limits.remaining }, DailyBulkV2QueryJobs: { Max: 10000, Remaining: 9990 } })
      const describe = new RegExp(`^${data}/sobjects/([A-Za-z0-9_]+)/describe$`).exec(u.pathname)
      if (describe) {
        const fields = state.describe[describe[1]!]
        if (!fields) return error(res, 404, 'NOT_FOUND')
        return send(res, 200, { name: describe[1], fields: fields.map((name) => ({ name })) })
      }
      const rest = u.pathname === `${data}/query` || u.pathname.startsWith(`${data}/query/`)
      if (rest) {
        // REST dotaz: první stránka podle q, další podle nextRecordsUrl s pořadím v cestě.
        const [soql, offset] = u.pathname === `${data}/query` ? [query.q ?? '', 0] : (() => {
          const [q, o] = Buffer.from(u.pathname.slice(`${data}/query/`.length), 'base64url').toString().split('\u0000')
          return [q!, Number(o)]
        })()
        let parsed
        try {
          parsed = parseSoql(soql)
        } catch {
          return error(res, 400, 'MALFORMED_QUERY')
        }
        const source: Record<string, FakeRow[]> = {
          Organization: [{ Id: state.orgId, DefaultCurrencyIsoCode: state.currency }],
          OpportunityStage: state.stages,
          LeadStatus: state.leadStatuses,
          User: state.users,
          Group: state.queues.map((q) => ({ ...q, Type: 'Queue' })),
        }
        const all = (source[parsed.object] ?? []).filter(parsed.where)
        const slice = all.slice(offset, offset + state.pageSize).map((r) => ({ attributes: { type: parsed.object }, ...Object.fromEntries(parsed.fields.map((f) => [f, r[f] ?? null])) }))
        const done = offset + state.pageSize >= all.length
        return send(res, 200, { totalSize: all.length, done, records: slice, ...(done ? {} : { nextRecordsUrl: `${data}/query/${Buffer.from(`${soql}\u0000${offset + state.pageSize}`).toString('base64url')}` }) })
      }
      if (u.pathname === `${data}/jobs/query` && method === 'POST') {
        const b = JSON.parse(body) as { operation?: string; query?: string; contentType?: string }
        if (!['query', 'queryAll'].includes(b.operation ?? '') || b.contentType !== 'CSV') return error(res, 400, 'INVALIDJOB')
        let parsed
        try {
          parsed = parseSoql(b.query ?? '')
        } catch {
          return error(res, 400, 'MALFORMED_QUERY')
        }
        const known = state.describe[parsed.object]
        if (known && parsed.fields.some((f) => !known.includes(f))) return error(res, 400, 'INVALID_FIELD')
        const id = `750${randomBytes(8).toString('hex').slice(0, 15)}`
        state.jobs.set(id, { id, object: parsed.object, operation: b.operation!, query: b.query!, fields: parsed.fields, rows: (state.objects[parsed.object] ?? []).filter(parsed.where), states: [...state.nextJobStates] })
        state.nextJobStates = []
        return send(res, 200, { id, operation: b.operation, object: parsed.object, createdById: '005000000000001AAA', createdDate: new Date().toISOString(), systemModstamp: new Date().toISOString(), state: 'UploadComplete', concurrencyMode: 'Parallel', contentType: 'CSV', apiVersion: Number(state.version), lineEnding: 'LF', columnDelimiter: 'COMMA' })
      }
      const job = new RegExp(`^${data}/jobs/query/([A-Za-z0-9]+)(/results)?$`).exec(u.pathname)
      if (job) {
        const j = state.jobs.get(job[1]!)
        if (!j) return error(res, 404, 'NOT_FOUND')
        if (!job[2]) {
          // Stavy úlohy jdou po řadě, konečný stav Failed nebo Aborted zůstává, po vyčerpání je úloha JobComplete.
          const first = j.states[0]
          const stateNow = first === undefined ? 'JobComplete' : ['Failed', 'Aborted'].includes(first) ? first : j.states.shift()!
          return send(res, 200, { id: j.id, operation: j.operation, object: j.object, state: stateNow, numberRecordsProcessed: j.rows.length, retries: 0, totalProcessingTime: 10 })
        }
        if (req.headers.accept !== 'text/csv') return error(res, 400, 'INVALID_ACCEPT')
        const offset = query.locator ? Number(Buffer.from(query.locator, 'base64url').toString()) : 0
        const size = Math.min(Number(query.maxRecords) || state.pageSize, state.pageSize)
        const rows = j.rows.slice(offset, offset + size)
        const csv = [j.fields.map((f) => `"${f}"`).join(','), ...rows.map((r) => j.fields.map((f) => csvValue(r[f])).join(','))].join('\n') + '\n'
        const next = offset + size < j.rows.length ? Buffer.from(String(offset + size)).toString('base64url') : 'null'
        return send(res, 200, csv, { 'Sforce-Locator': next, 'Sforce-NumberOfRecords': String(rows.length) })
      }
      return error(res, 404, 'NOT_FOUND')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return Object.assign(state, {
    url,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }) as FakeSalesforce
}
