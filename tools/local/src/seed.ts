// Seed testovacích dat lokálního prostředí výhradně přes API kontraktu. Každý krok nejdřív zjistí, zda záznam nebo stav
// už existuje, takže opakovaný běh nic nezdvojí. Záznamy zakládá jejich vlastník přihlášený přes Keycloak, aby audit
// a historie odpovídaly běžnému provozu. Spuštění: tools/local/up.sh, nebo ručně viz docs/provoz/lokalni-prostredi.md.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Api, ApiError, Keycloak, czk, dateFromNow, money, daysFromNow, env, log, sha256, type LocalUser, type S } from './lib.ts'
import {
  ACCOUNTS,
  ALLOWED_CURRENCIES,
  ACTIVITIES,
  DEALS,
  DISCOUNT_RULES,
  DUPLICATE_ACCOUNT,
  DUPLICATE_CONTACT,
  LEADS,
  ORG,
  REASON_CODES,
  SALES_PIPELINE,
  SALES_STAGES,
  SERVICE_PIPELINE,
  SERVICE_STAGES,
  TASKS,
  TEAMS,
  USERS,
  type DealSpec,
  type LeadSpec,
  type TeamKey,
  type UserKey,
} from './data.ts'

const kc = new Keycloak(env('KEYCLOAK_URL'), process.env.KEYCLOAK_REALM ?? 'crm', env('SEED_CLIENT_ID'), env('SEED_CLIENT_SECRET'), env('LOCAL_USER_PASSWORD'))
const api = new Api(env('CRM_API_URL'), kc)
const admin = USERS.alena
// Pilotní definice právní kontroly bez fáze podpisu z provozní dokumentace (ADR-144). V kontejneru seedu je adresář
// připojený zvlášť (compose.yaml, DEFINITIONS_DIR), jinak se čte přímo z repozitáře.
const DEFINITIONS_DIR = process.env.DEFINITIONS_DIR ?? resolve(import.meta.dirname, '../../../docs/provoz/definice')
const LEGAL_PILOT = JSON.parse(readFileSync(resolve(DEFINITIONS_DIR, 'pravni-kontrola-pilot.json'), 'utf8')) as S['ProcessDefinitionWrite']
// Role řešitelů předprodeje z pilotní definice, posuzovatelka smluv řešitelkou předprodeje není (ADR-175).
const PRESALES_ROLES = (JSON.parse(readFileSync(resolve(DEFINITIONS_DIR, 'predprodej-pilot.json'), 'utf8')) as S['ProcessDefinitionWrite']).resolver_roles
const u = (key: UserKey): LocalUser => USERS[key]

type Pipeline = S['Pipeline']
type Deal = S['Deal']
type Process = S['ProcessInstance']
type Lead = S['Lead']

const state = {
  teams: new Map<TeamKey, string>(),
  pipelines: new Map<'sales' | 'service', Pipeline>(),
  accounts: new Map<string, S['Account']>(),
  contacts: new Map<string, S['Contact'][]>(),
  deals: new Map<string, Deal>(),
  leads: new Map<string, Lead>(),
  presalesDone: '',
  legalStages: [] as string[],
}

function stageId(pipeline: 'sales' | 'service', name: string): string {
  const s = state.pipelines.get(pipeline)!.stages.find((x) => x.name === name)
  if (!s) throw new Error(`Pipeline ${pipeline} nemá fázi ${name}`)
  return s.id
}

// 1. Uživatelé: CRM je zná z prvního přihlášení (ADR-90).
async function users() {
  for (const user of Object.values(USERS)) {
    const me = await api.get<S['User']>(user, '/v1/users/me')
    if (me.id !== user.id) throw new Error(`Uživatel ${user.username} má v tokenu jiné id ${me.id}, realm neodpovídá šabloně`)
  }
  log(`přihlášeno ${Object.keys(USERS).length} uživatelů`)
}

// 2. Týmy a hierarchie s platností (ADR-58, ADR-70).
async function org() {
  const teams = (await api.get<{ items: S['Team'][] }>(admin, '/v1/org/teams')).items
  for (const [key, name] of Object.entries(TEAMS) as [TeamKey, string][]) {
    const found = teams.find((t) => t.name === name) ?? (await api.post<S['Team']>(admin, '/v1/org/teams', { name }))
    state.teams.set(key, found.id)
  }
  const validFrom = `${new Date().getUTCFullYear()}-01-01`
  let created = 0
  for (const o of ORG) {
    const userId = u(o.user).id
    const current = await api.all<S['OrgAssignment']>(admin, `/v1/org/assignments?user_id=${userId}&at=${dateFromNow(0)}`)
    const managerId = o.manager ? u(o.manager).id : null
    const teamId = o.team ? state.teams.get(o.team)! : null
    if (current.some((a) => a.manager_id === managerId && a.team_id === teamId)) continue
    await api.post(admin, '/v1/org/assignments', { user_id: userId, manager_id: managerId, team_id: teamId, valid_from: validFrom, reason: 'Lokální testovací data' })
    created++
  }
  log(`týmy ${state.teams.size}, nová organizační přiřazení ${created}`)
}

// 3. Číselníky důvodů nad rámec výchozích položek (ADR-47).
async function reasonCodes() {
  const items = (await api.get<{ items: S['ReasonCode'][] }>(admin, '/v1/settings/reason-codes')).items
  for (const r of REASON_CODES) {
    if (items.some((x) => x.list === r.list && x.code === r.code)) continue
    await api.post(admin, '/v1/settings/reason-codes', r)
    log(`číselník ${r.list}: ${r.code}`)
  }
}

// 4. Pipeline s branami (ADR-49, ADR-54, ADR-72).
async function pipelines() {
  const items = (await api.get<{ items: Pipeline[] }>(admin, '/v1/pipelines')).items
  const ensure = async (key: 'sales' | 'service', name: string, stages: readonly { name: string; gates?: readonly { process_type: string; required_outcome: string }[] }[], teamId: string | null) => {
    let found = items.find((p) => p.name === name) ?? (await api.post<Pipeline>(admin, '/v1/pipelines', { name, team_id: teamId, stages }))
    // Pipeline z dřívějšího běhu seedu nemusí mít brány podle současných dat, například bránu právní kontroly (C8).
    const gatesOf = (gates: readonly { process_type: string; required_outcome: string }[] | undefined) => (gates ?? []).map((g) => `${g.process_type}:${g.required_outcome}`).sort().join()
    const stale = found.stages.filter((x) => !x.archived).some((x) => gatesOf(x.gates) !== gatesOf(stages.find((spec) => spec.name === x.name)?.gates))
    if (stale) {
      found = await api.call<Pipeline>(admin, `/v1/pipelines/${found.id}`, {
        method: 'PUT',
        ifMatch: found.version,
        body: { name: found.name, team_id: found.team_id ?? null, stages: found.stages.map((x) => ({ ...x, gates: x.archived ? x.gates ?? [] : (stages.find((spec) => spec.name === x.name)?.gates ?? []) })) },
      })
      log(`pipeline ${name}: brány podle testovacích dat`)
    }
    state.pipelines.set(key, found)
  }
  await ensure('sales', SALES_PIPELINE, SALES_STAGES, state.teams.get('sales')!)
  await ensure('service', SERVICE_PIPELINE, SERVICE_STAGES, null)
  log('pipeline Prodej a Servisní smlouvy')
}

// 5. Definice podprocesů: pevný řešitel předprodeje s rolemi řešitelů z pilotní definice, právní kontrola podle pilotní
// definice bez fáze podpisu s frontou role legal ve fázi Posouzení i Podpis mimo CRM, uložená beze změny
// (ADR-54, ADR-63, ADR-144, ADR-174, ADR-175).
async function definitions() {
  const defs = (await api.get<{ items: S['ProcessDefinition'][] }>(admin, '/v1/process-definitions')).items
  const presales = defs.find((d) => d.type === 'presales')!
  const legal = defs.find((d) => d.type === 'legal_review')!
  const stage = (s: S['ProcessDefinition']['stages'][number], extra: object = {}) => ({
    id: s.id,
    name: s.name,
    order: s.order,
    completion: s.completion,
    can_reject: s.can_reject,
    terminal_outcome: s.terminal_outcome,
    assignee_role: s.assignee_role ?? null,
    assignee_user_id: s.assignee_user_id ?? null,
    sla_hours: s.sla_hours ?? null,
    ...extra,
  })
  const sameRoles = (a: readonly string[] | undefined, b: readonly string[]) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...b].sort())
  if (presales.stages[0]?.assignee_user_id !== USERS.petr.id || !sameRoles(presales.resolver_roles, PRESALES_ROLES)) {
    const [first, ...rest] = presales.stages
    await api.call(admin, `/v1/process-definitions/${presales.id}`, {
      method: 'PUT',
      ifMatch: presales.version,
      body: { name: presales.name, attachable_to: presales.attachable_to, resolver_roles: PRESALES_ROLES, stages: [stage(first!, { assignee_user_id: USERS.petr.id, sla_hours: 72 }), ...rest.map((s) => stage(s))] },
    })
    log('předprodej: řešitel Petr Technik')
  }
  // Tvar porovnává i frontu role a pevného řešitele, aby prostředí z dřívějšího běhu seedu s Lucií jako pevnou řešitelkou
  // Posouzení nebo s frontou sales dostalo frontu legal v obou fázích.
  const shape = (stages: readonly { name: string; completion?: string; terminal_outcome?: string; assignee_role?: string | null; assignee_user_id?: string | null }[]) =>
    JSON.stringify(stages.map((s) => [s.name, s.completion ?? 'manual', s.terminal_outcome ?? 'none', s.assignee_role ?? null, s.assignee_user_id ?? null]))
  if (shape(legal.stages) !== shape(LEGAL_PILOT.stages) || !sameRoles(legal.resolver_roles, LEGAL_PILOT.resolver_roles)) {
    await api.call(admin, `/v1/process-definitions/${legal.id}`, { method: 'PUT', ifMatch: legal.version, body: LEGAL_PILOT })
    log('právní kontrola: pilotní definice bez fáze podpisu, fronta role legal')
  }
  const fresh = (await api.get<{ items: S['ProcessDefinition'][] }>(admin, '/v1/process-definitions')).items
  state.presalesDone = fresh.find((d) => d.type === 'presales')!.stages.find((s) => s.terminal_outcome === 'completed')!.id
  state.legalStages = fresh.find((d) => d.type === 'legal_review')!.stages.map((s) => s.id)
}

// 6. Pravidla schválení slevy na třech úrovních (ADR-50, ADR-76, ADR-77).
async function discountRules() {
  const items = (await api.get<{ items: S['DiscountRule'][] }>(admin, '/v1/settings/discount-rules')).items
  for (const r of DISCOUNT_RULES) {
    if (items.some((x) => x.level === r.level && x.active)) continue
    await api.post(admin, '/v1/settings/discount-rules', { ...r, active: true })
    log(`pravidlo slevy úrovně ${r.level}`)
  }
}

// 6b. Měny obchodů (ADR-181). Pravidla slev už mají prahy pro všechny měny, teprve potom se měny povolí. Přidat do politiky
// jde jen CZK a měnu posledního staženého lístku ČNB, proto se bez lístku kurzy nejdřív stáhnou ručním stažením za posledních
// 14 dní (ADR-177). Lokální prostředí k tomu potřebuje přístup na www.cnb.cz.
async function currencies() {
  const policies = await api.get<S['Policies']>(admin, '/v1/settings/policies')
  const current = policies.values.allowed_currencies ?? []
  const missing = ALLOWED_CURRENCIES.filter((c) => !current.includes(c))
  if (!missing.length) return
  await ensureRates(missing.filter((c) => c !== 'CZK'))
  await api.call(admin, '/v1/settings/policies', {
    method: 'PATCH',
    ifMatch: policies.version,
    body: { values: { allowed_currencies: [...current, ...missing] }, reason: 'Měny obchodů lokálního prostředí' },
  })
  log(`měny obchodů: ${[...current, ...missing].join(', ')}`)
}

// Měny lístku ČNB platného dnes. Bez staženého lístku vrací API 404 a seznam je prázdný.
async function listedCurrencies(): Promise<string[]> {
  const r = await api.raw(admin, '/v1/exchange-rates')
  if (r.status === 404) return []
  if (r.status !== 200) throw new ApiError(r.status, r.body, `GET /v1/exchange-rates jako ${admin.username}`)
  return (r.body as S['ExchangeRateList']).items.map((i) => i.currency)
}

async function ensureRates(needed: string[]) {
  const absent = async () => {
    const listed = await listedCurrencies()
    return needed.filter((c) => !listed.includes(c))
  }
  if (!(await absent()).length) return
  // Den ČNB je pražský, stažení smí skončit nejpozději dnešním dnem v tomto pásmu.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague' }).format(new Date())
  const from = new Date(`${today}T00:00:00Z`)
  from.setUTCDate(from.getUTCDate() - 14)
  let job = await api.post<S['ExchangeRateFetch']>(admin, '/v1/settings/exchange-rates/fetches', { from: from.toISOString().slice(0, 10), to: today })
  log(`kurzy ČNB: ruční stažení ${job.from} až ${job.to}`)
  const deadline = Date.now() + 120_000
  while (job.status === 'queued' || job.status === 'running') {
    if (Date.now() > deadline) throw new Error('Ruční stažení kurzů ČNB nedoběhlo do 2 minut. Ověřte, že API běží a dosáhne na www.cnb.cz.')
    await new Promise((r) => setTimeout(r, 2000))
    job = await api.get<S['ExchangeRateFetch']>(admin, `/v1/settings/exchange-rates/fetches/${job.id}`)
  }
  if (job.status === 'failed') throw new Error(`Ruční stažení kurzů ČNB selhalo (${job.error_code}). Seed potřebuje lístek kvůli měnám obchodů, ověřte přístup API na www.cnb.cz.`)
  const still = await absent()
  if (still.length) throw new Error(`Lístek ČNB neobsahuje měny ${still.join(', ')}, politiku měn obchodů nejde nastavit.`)
}

// 7. Firmy a kontakty. Duplicitní firma a kontakt založí kandidáty deduplikace (ADR-68).
async function accountsAndContacts() {
  for (const a of await api.all<S['Account']>(admin, '/v1/accounts')) state.accounts.set(a.name, a)
  for (const c of await api.all<S['Contact']>(admin, '/v1/contacts')) {
    const key = c.email?.toLowerCase() ?? ''
    state.contacts.set(key, [...(state.contacts.get(key) ?? []), c])
  }
  let accounts = 0
  let contacts = 0
  for (const spec of ACCOUNTS) {
    let account = state.accounts.get(spec.name)
    if (!account) {
      account = await api.post<S['Account']>(u(spec.owner), '/v1/accounts', { name: spec.name, owner_id: u(spec.owner).id, ...(spec.ico ? { ico: spec.ico } : {}) })
      state.accounts.set(spec.name, account)
      accounts++
    }
    for (const [i, [first, last]] of spec.contacts.entries()) {
      const email = `${ascii(first.replace(/^MUDr\. /, ''))}.${ascii(last)}@${spec.domain}`
      if (state.contacts.has(email)) continue
      const phone = `+4206${String(10000000 + (accounts * 7919 + contacts * 104729 + i * 31) % 89999999).padStart(8, '0')}`
      const c = await api.post<S['Contact']>(u(spec.owner), '/v1/contacts', { first_name: first, last_name: last, email, phone, account_id: account.id, owner_id: u(spec.owner).id })
      state.contacts.set(email, [c])
      contacts++
    }
  }
  if (![...state.accounts.values()].some((a) => a.name === DUPLICATE_ACCOUNT.name)) {
    const dup = await api.post<S['Account']>(u(DUPLICATE_ACCOUNT.owner), '/v1/accounts', { name: DUPLICATE_ACCOUNT.name, owner_id: u(DUPLICATE_ACCOUNT.owner).id })
    state.accounts.set(dup.name, dup)
    accounts++
  }
  const dupKey = DUPLICATE_CONTACT.email.toLowerCase()
  if ((state.contacts.get(dupKey) ?? []).length < 2) {
    await api.post(u(DUPLICATE_CONTACT.owner), '/v1/contacts', { first_name: DUPLICATE_CONTACT.first, last_name: DUPLICATE_CONTACT.last, email: DUPLICATE_CONTACT.email, phone: DUPLICATE_CONTACT.phone, owner_id: u(DUPLICATE_CONTACT.owner).id })
    contacts++
  }
  log(`nové firmy ${accounts}, nové kontakty ${contacts}`)
}

const ascii = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')

const firstContact = (accountName: string) => {
  const id = state.accounts.get(accountName)?.id
  for (const list of state.contacts.values()) for (const c of list) if (c.account_id === id) return c
  return undefined
}

// Proces daného typu na rodiči, nejnovější podle začátku.
async function processes(owner: LocalUser, parentType: 'deal' | 'lead', parentId: string, type: S['ProcessStart']['type']): Promise<Process[]> {
  const items = await api.all<Process>(owner, `/v1/processes?parent_type=${parentType}&parent_id=${parentId}`)
  return items.filter((p) => p.type === type && p.status !== 'cancelled')
}

// Předprodej: spustí vlastník, řešitele určí definice, dokončí Petr Technik (ADR-76, ADR-97).
async function presales(owner: LocalUser, parentType: 'deal' | 'lead', parentId: string, target: 'running' | 'completed') {
  let [p] = await processes(owner, parentType, parentId, 'presales')
  if (!p) p = await api.post<Process>(owner, '/v1/processes', { type: 'presales', parent_type: parentType, parent_id: parentId })
  if (target === 'completed' && p.status === 'active') {
    await api.post(USERS.petr, `/v1/processes/${p.id}/transition`, { stage_id: state.presalesDone }, p.version)
  }
}

// Smlouva jako příloha obchodu: nahrání přímo do úložiště předpodepsanou URL se SHA-256 a potvrzení (ADR-106, ADR-129).
// Bez vlastního obsahu je příloha jednostránkové PDF s titulkem.
async function attachment(owner: LocalUser, parentType: S['AttachmentInit']['parent_type'], parentId: string, filename: string, title: string, file?: { mime: string; body: Uint8Array<ArrayBuffer> }): Promise<string> {
  const existing = await api.all<S['Attachment']>(owner, `/v1/attachments?parent_type=${parentType}&parent_id=${parentId}`)
  const found = existing.find((a) => a.filename === filename && a.status === 'available')
  if (found) return found.id
  const body = file?.body ?? pdf(title)
  const init = await api.post<S['AttachmentUpload']>(owner, '/v1/attachments', { parent_type: parentType, parent_id: parentId, filename, mime: file?.mime ?? 'application/pdf', size_bytes: body.length, sha256: sha256(body) })
  const put = await fetch(init.upload_url!, { method: 'PUT', headers: init.upload_headers ?? {}, body })
  if (!put.ok) throw new Error(`Nahrání ${filename} do úložiště selhalo: HTTP ${put.status} ${await put.text()}`)
  await api.post(owner, `/v1/attachments/${init.id}/complete`, undefined, init.version ?? 1)
  log(`příloha ${filename}`)
  return init.id!
}

// Právní kontrola smlouvy: spustí vlastník s posuzovanou verzí, frontu určí definice. completed ji Lucie Právníková
// posune všemi fázemi pilotní definice až do Dokončeno, takže brána fáze Smlouva projde (ADR-63, ADR-72, ADR-144).
// Posouzení i Podpis mimo CRM jdou do fronty role legal a Lucie je posune jako její členka, která obchod nevlastní (ADR-97, ADR-174).
async function legalReview(owner: LocalUser, deal: Deal, attachmentId: string, target: 'running' | 'completed') {
  let [p] = await processes(owner, 'deal', deal.id, 'legal_review')
  if (!p) p = await api.post<Process>(owner, '/v1/processes', { type: 'legal_review', parent_type: 'deal', parent_id: deal.id, attachment_id: attachmentId })
  if (target !== 'completed') return
  while (p.status === 'active') {
    const next: string | undefined = state.legalStages[state.legalStages.indexOf(p.stage_id) + 1]
    if (!next) throw new Error(`Právní kontrola obchodu ${deal.name} nemá další fázi`)
    p = await api.post<Process>(USERS.lucie, `/v1/processes/${p.id}/transition`, { stage_id: next }, p.version)
  }
  if (p.status !== 'completed') throw new Error(`Právní kontrola obchodu ${deal.name} skončila ve stavu ${p.status}`)
}

// Malé platné PDF s jedním řádkem textu bez diakritiky, aby šlo otevřít v prohlížeči.
// Tón 440 Hz ve formátu WAV (PCM 8 kHz, 16 bit, mono).
function toneWav(seconds = 2): Uint8Array<ArrayBuffer> {
  const rate = 8000
  const samples = rate * seconds
  const buf = new DataView(new ArrayBuffer(44 + samples * 2))
  const text = (at: number, s: string) => [...s].forEach((c, i) => buf.setUint8(at + i, c.charCodeAt(0)))
  text(0, 'RIFF')
  buf.setUint32(4, 36 + samples * 2, true)
  text(8, 'WAVEfmt ')
  buf.setUint32(16, 16, true)
  buf.setUint16(20, 1, true)
  buf.setUint16(22, 1, true)
  buf.setUint32(24, rate, true)
  buf.setUint32(28, rate * 2, true)
  buf.setUint16(32, 2, true)
  buf.setUint16(34, 16, true)
  text(36, 'data')
  buf.setUint32(40, samples * 2, true)
  for (let i = 0; i < samples; i++) buf.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), true)
  return new Uint8Array(buf.buffer)
}

function pdf(title: string): Uint8Array<ArrayBuffer> {
  const text = ascii(title) === '' ? 'Dokument' : title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[()\\]/g, '')
  const content = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((o, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(out)
}

// Schválení slevy: spustí vlastník, úrovně schvalují nadřízení podle hierarchie, poslední úroveň fronta role admin (ADR-50, ADR-76).
// partly schválí všechny úrovně kromě poslední, approved všechny.
async function discount(owner: LocalUser, deal: Deal, target: 'pending' | 'approved' | 'partly') {
  let [p] = await processes(owner, 'deal', deal.id, 'discount_approval')
  if (!p) p = await api.post<Process>(owner, '/v1/processes', { type: 'discount_approval', parent_type: 'deal', parent_id: deal.id })
  if (target === 'pending') return
  const required = p.approval?.required_level ?? 1
  const last = target === 'approved' ? required : required - 1
  for (let level = 1; level <= last; level++) {
    const current = await api.get<Process>(admin, `/v1/processes/${p.id}`)
    const step = current.approval?.steps?.find((s) => s.level === level)
    if (!step || step.decision !== 'pending') continue
    const approver = step.approver_id ? Object.values(USERS).find((x) => x.id === step.approver_id) : step.approver_role === 'admin' ? USERS.bohumil : undefined
    if (!approver) throw new Error(`Úroveň ${level} schválení obchodu ${deal.name} nemá známého schvalovatele`)
    await api.post(approver, `/v1/processes/${p.id}/decision`, { decision: 'approve', comment: 'Schváleno v rámci testovacích dat' }, current.version)
  }
}

async function freshDeal(owner: LocalUser, id: string): Promise<Deal> {
  return api.get<Deal>(owner, `/v1/deals/${id}`)
}

// Posun obchodu fázemi pipeline do cílové fáze. Návrat zpět seed nedělá.
async function moveTo(owner: LocalUser, deal: Deal, stage: string, extra: object = {}): Promise<Deal> {
  const target = stageId('sales', stage)
  if (deal.stage_id === target) return deal
  return api.post<Deal>(owner, `/v1/deals/${deal.id}/stage`, { stage_id: target, ...extra }, deal.version)
}

async function dealScenario(spec: DealSpec) {
  const owner = u(spec.owner)
  const pipeline = spec.pipeline ?? 'sales'
  let deal = state.deals.get(spec.name)
  if (!deal) {
    const contact = firstContact(spec.account)
    deal = await api.post<Deal>(owner, '/v1/deals', {
      name: spec.name,
      account_id: state.accounts.get(spec.account)!.id,
      pipeline_id: state.pipelines.get(pipeline)!.id,
      stage_id: state.pipelines.get(pipeline)!.stages[0]!.id,
      amount: money(spec.amount, spec.currency ?? 'CZK'),
      ...(spec.list ? { list_amount: money(spec.list, spec.currency ?? 'CZK') } : {}),
      ...(contact ? { primary_contact_id: contact.id } : {}),
      expected_close_date: dateFromNow(spec.closeInDays),
      owner_id: owner.id,
    })
    state.deals.set(spec.name, deal)
  }
  if (deal.status !== 'open' || pipeline !== 'sales') return
  const order = SALES_STAGES.map((s) => s.name as string)
  const targetIndex = order.indexOf(spec.stage)
  const step = async (name: string) => {
    if (order.indexOf(name) <= targetIndex && order.indexOf(name) > order.indexOf(stageName(deal!))) deal = await moveTo(owner, deal!, name)
  }
  if (spec.lost) {
    await step('Analýza potřeb')
    deal = await freshDeal(owner, deal.id)
    deal = await moveTo(owner, deal, 'Prohráno', { closed_at: dateFromNow(-spec.lost.daysAgo), loss_reason_code: spec.lost.reason, loss_note: spec.lost.note })
    return
  }
  await step('Analýza potřeb')
  if (spec.presales) await presales(owner, 'deal', deal.id, spec.presales)
  if (spec.discount) await discount(owner, deal, spec.discount)
  const contract = spec.contract ? await attachment(owner, 'deal', deal.id, `Smlouva ${deal.name}.pdf`, `Smlouva ${deal.name}`) : null
  if (spec.legal) {
    if (!contract) throw new Error(`Obchod ${deal.name} má právní kontrolu bez smlouvy`)
    await legalReview(owner, deal, contract, spec.legal)
  }
  deal = await freshDeal(owner, deal.id)
  await step('Nabídka')
  await step('Vyjednávání')
  await step('Smlouva')
  if (spec.won) {
    deal = await freshDeal(owner, deal.id)
    deal = await moveTo(owner, deal, 'Vyhráno', { closed_at: dateFromNow(-spec.won.daysAgo) })
  }
  if (spec.hold && !deal.on_hold) {
    deal = await freshDeal(owner, deal.id)
    deal = await api.post<Deal>(owner, `/v1/deals/${deal.id}/hold`, { on_hold: true, on_hold_until: dateFromNow(spec.hold.days), reason: spec.hold.reason }, deal.version)
  }
}

const stageName = (deal: Deal) => state.pipelines.get('sales')!.stages.find((s) => s.id === deal.stage_id)?.name ?? ''

// 8. Obchody v různých fázích, s branami, schválením, pozastavením, výhrou a prohrou.
async function deals() {
  for (const d of await api.all<Deal>(admin, '/v1/deals')) state.deals.set(d.name, d)
  for (const spec of DEALS) await dealScenario(spec)
  log(`obchody ${DEALS.length}`)
}

// 9. Leady ve všech stavech včetně konverze s přenosem dokončeného předprodeje (ADR-44, ADR-66, ADR-73).
async function leads() {
  for (const l of await api.all<Lead>(admin, '/v1/leads')) if (l.email) state.leads.set(l.email, l)
  for (const spec of LEADS) await leadScenario(spec)
  log(`leady ${LEADS.length}`)
}

async function leadScenario(spec: LeadSpec) {
  const creator = spec.owner ? u(spec.owner) : admin
  let lead = state.leads.get(spec.email)
  if (!lead) {
    const phone = `+4207${String(Math.abs(hash(spec.email)) % 100000000).padStart(8, '0')}`
    const res = await api.post<{ lead: Lead }>(creator, '/v1/leads', {
      first_name: spec.first,
      last_name: spec.last,
      company_name: spec.company,
      email: spec.email,
      phone,
      source: spec.source,
      ...(spec.owner ? { owner_id: u(spec.owner).id } : {}),
    })
    lead = res.lead
    state.leads.set(spec.email, lead)
  }
  if (lead.status === spec.target || lead.status === 'converted') return
  const owner = creator
  // Zaznamenaný kontakt přepne lead do contacted asynchronně handlerem události activity.created (ADR-44).
  // Seed stav ručně nemění, počká na handler. Ruční změna by soupeřila s handlerem o verzi a skončila 412.
  if (spec.target !== 'new' && lead.status === 'new') {
    await api.post(owner, '/v1/activities', { kind: 'call', occurred_at: daysFromNow(-2, 9), subject: 'Úvodní hovor', body_snippet: `Představení služeb pro ${spec.company}.`, lead_id: lead.id })
    lead = await waitForLead(owner, lead.id, (l) => l.status !== 'new', 'přechod do contacted po zaznamenaném hovoru (handler leads.first_contact)')
  }
  if (spec.presales) await presales(owner, 'lead', lead.id, spec.presales)
  if (spec.target === 'contacted') return
  // If-Match vždy z aktuální verze. Předprodej a handlery událostí mezi kroky verzi leadu mění.
  lead = await freshLead(owner, lead.id)
  if (spec.target === 'disqualified') {
    if (lead.status !== 'disqualified') await api.post(owner, `/v1/leads/${lead.id}/status`, { status: 'disqualified', reason_code: spec.reason, reason: 'Testovací data' }, lead.version)
    return
  }
  if (lead.status !== 'qualified') await api.post<Lead>(owner, `/v1/leads/${lead.id}/status`, { status: 'qualified' }, lead.version)
  if (spec.target === 'converted') {
    lead = await freshLead(owner, lead.id)
    await api.post(owner, `/v1/leads/${lead.id}/convert`, { deal_name: `${spec.company}: první zakázka`, deal_amount: czk(spec.dealAmount ?? 100000), pipeline_id: state.pipelines.get('sales')!.id }, lead.version)
  }
}

async function freshLead(owner: LocalUser, id: string): Promise<Lead> {
  return api.get<Lead>(owner, `/v1/leads/${id}`)
}

// Čeká na asynchronní změnu leadu z handleru události (relay outboxu běží v API). Dotazuje se s rostoucím odstupem
// a po limitu skončí chybou s posledním stavem, aby nefunkční relay nebo handler nezůstaly skryté.
async function waitForLead(owner: LocalUser, id: string, done: (lead: Lead) => boolean, what: string, timeoutMs = 30000): Promise<Lead> {
  const deadline = Date.now() + timeoutMs
  let delay = 100
  for (;;) {
    const lead = await freshLead(owner, id)
    if (done(lead)) return lead
    if (Date.now() >= deadline) throw new Error(`Lead ${id} nedokončil ${what} do ${timeoutMs / 1000} s, stav ${lead.status}, verze ${lead.version}`)
    await new Promise((r) => setTimeout(r, delay))
    delay = Math.min(delay * 2, 1000)
  }
}

function hash(s: string): number {
  let h = 0
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) | 0
  return h
}

// 10. Aktivity k firmám, kontaktům a obchodům.
async function activities() {
  let created = 0
  for (const a of ACTIVITIES) {
    const account = state.accounts.get(a.account!)!
    const owner = Object.values(USERS).find((x) => x.id === account.owner_id)!
    const existing = await api.all<S['Activity']>(owner, `/v1/activities?account_id=${account.id}`)
    if (existing.some((x) => x.subject === a.subject)) continue
    const deal = a.deal ? state.deals.get(a.deal) : undefined
    const contact = a.contactOf ? firstContact(a.contactOf) : undefined
    await api.post(owner, '/v1/activities', {
      kind: a.kind,
      occurred_at: daysFromNow(-a.daysAgo, 9 + (created % 7)),
      subject: a.subject,
      body_snippet: a.snippet,
      account_id: account.id,
      ...(deal ? { deal_id: deal.id } : {}),
      ...(contact ? { contact_id: contact.id } : {}),
    })
    created++
  }
  log(`nové aktivity ${created}`)
}

// 11. Úkoly s termíny v minulosti i budoucnosti, jeden splněný.
async function tasks() {
  let created = 0
  for (const t of TASKS) {
    const assignee = u(t.assignee)
    const existing = await api.all<S['Task']>(assignee, `/v1/tasks?assignee_id=${assignee.id}`)
    let task = existing.find((x) => x.title === t.title)
    if (!task) {
      const related = t.deal ? { deal_id: state.deals.get(t.deal)!.id } : t.account ? { account_id: state.accounts.get(t.account)!.id } : t.lead ? { lead_id: state.leads.get(t.lead)!.id } : undefined
      // Úkol k záznamu zakládá jeho vlastník, řešitel s vlastním rozsahem dat by cizí obchod neviděl (ADR-104).
      const ownerId = t.deal ? state.deals.get(t.deal)!.owner_id : t.account ? state.accounts.get(t.account)!.owner_id : t.lead ? state.leads.get(t.lead)!.owner_id : null
      const creator = Object.values(USERS).find((x) => x.id === ownerId) ?? assignee
      task = await api.post<S['Task']>(creator, '/v1/tasks', { title: t.title, due_at: daysFromNow(t.dueInDays, 14), assignee_id: assignee.id, ...(related ? { related } : {}) })
      created++
    }
    if (t.done && task.status === 'open') await api.call(assignee, `/v1/tasks/${task.id}`, { method: 'PATCH', body: { status: 'done' }, ifMatch: task.version })
  }
  log(`nové úkoly ${created}`)
}

// 12. Další přílohy a uložené pohledy (ADR-121). Sdílený pohled týmu zakládá držitel crm:settings:admin.
async function extras() {
  const account = state.accounts.get('Strojírny Bystřice a.s.')!
  await attachment(USERS.ondrej, 'account', account.id, 'Prezentace řešení pro výrobu.pdf', 'Prezentace reseni pro vyrobu')
  // Příloha kontaktu a poznámka s přílohou v časové ose kontaktu (ADR-51).
  const contact = firstContact('Strojírny Bystřice a.s.')!
  await attachment(USERS.ondrej, 'contact', contact.id, `Vizitka ${contact.first_name} ${contact.last_name}.pdf`, `Vizitka ${contact.first_name} ${contact.last_name}`)
  const noteSubject = 'Zápis z prohlídky linek'
  const notes = await api.all<S['Activity']>(USERS.ondrej, `/v1/activities?contact_id=${contact.id}`)
  const note =
    notes.find((x) => x.kind === 'note' && x.subject === noteSubject) ??
    (await api.post<S['Activity']>(USERS.ondrej, '/v1/activities', { kind: 'note', occurred_at: daysFromNow(-8, 16), subject: noteSubject, body_snippet: 'Rozpis linek a požadavků na napojení je v příloze.', account_id: account.id, contact_id: contact.id }))
  const text = new TextEncoder().encode('Linka 1: lisy, napojení na ERP\nLinka 2: svařovna\nLinka 3: expedice\n')
  await attachment(USERS.ondrej, 'activity', note.id, 'Zápis z prohlídky.txt', '', { mime: 'text/plain', body: new Uint8Array(text) as Uint8Array<ArrayBuffer> })
  // Hlasová poznámka k téže poznámce, krátký tón ve WAV, aby šel přehrávač proklikat bez mikrofonu (ADR-169).
  await attachment(USERS.ondrej, 'activity', note.id, 'Hlasová poznámka po prohlídce.wav', '', { mime: 'audio/wav', body: toneWav() })
  const views: { user: LocalUser; body: S['SavedViewCreate'] }[] = [
    { user: USERS.ondrej, body: { entity_type: 'deal', name: 'Moje otevřené obchody', visibility: 'private', filters: { status: 'open', owner_id: USERS.ondrej.id } } },
    { user: admin, body: { entity_type: 'deal', name: 'Otevřené obchody týmu Prodej', visibility: 'team', team_id: state.teams.get('sales')!, filters: { status: 'open', pipeline_id: state.pipelines.get('sales')!.id } } },
    { user: USERS.simona, body: { entity_type: 'lead', name: 'Nové leady', visibility: 'private', filters: { status: 'new' } } },
  ]
  for (const v of views) {
    const existing = (await api.get<{ items: S['SavedView'][] }>(v.user, `/v1/views?entity_type=${v.body.entity_type}`)).items
    if (existing.some((x) => x.name === v.body.name && x.status !== 'archived')) continue
    await api.post(v.user, '/v1/views', v.body)
    log(`pohled ${v.body.name}`)
  }
}

// 13. Vzorové firemní reporty s grafy a nástěnka Přehled obchodu (R4, ADR-189, ADR-190). Stejné definice má ukázka
// (apps/web/test/fakeReports.ts, sampleReports). Report firmy a nástěnku firmy zakládá správce, každý je spustí ve svém
// rozsahu dat.
async function reportsAndDashboard() {
  const reports: { name: string; description: string; definition: S['ReportDefinition'] }[] = [
    { name: 'Pipeline podle fáze', description: 'Součet částek otevřených obchodů podle fáze, přepočteno do měny subjektu.', definition: { entity: 'deal', kind: 'summary', filters: [{ field: 'status', operator: 'eq', value: 'open' }], groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }], currency_mode: 'legal_entity', display: { type: 'bar', aggregate: 1 } } },
    { name: 'Vyhrané obchody podle měsíce', description: 'Počet vyhraných obchodů podle měsíce uzavření.', definition: { entity: 'deal', kind: 'summary', filters: [{ field: 'status', operator: 'eq', value: 'won' }], groupings: [{ field: 'closed_at', period: 'month' }], aggregates: [{ function: 'count' }], currency_mode: 'legal_entity', display: { type: 'line' } } },
    { name: 'Aktivity podle druhu', description: 'Počet aktivit podle druhu.', definition: { entity: 'activity', kind: 'summary', groupings: [{ field: 'kind' }], aggregates: [{ function: 'count' }], currency_mode: 'legal_entity', display: { type: 'donut' } } },
    { name: 'Otevřené obchody za měsíc', description: 'Počet otevřených obchodů založených v tomto měsíci proti minulému.', definition: { entity: 'deal', kind: 'summary', filters: [{ field: 'status', operator: 'eq', value: 'open' }, { field: 'created_at', operator: 'in_period', value: { unit: 'month', offset: 0 } }], aggregates: [{ function: 'count' }], currency_mode: 'legal_entity', display: { type: 'metric', compare: 'previous_period' } } },
  ]
  const existing = (await api.get<{ items: S['Report'][] }>(admin, '/v1/reports?visibility=company')).items
  const ids = new Map<string, string>()
  for (const r of reports) {
    const found = existing.find((x) => x.name === r.name) ?? (await api.post<S['Report']>(admin, '/v1/reports', { name: r.name, description: r.description, visibility: 'company', definition: r.definition }))
    ids.set(r.name, found.id)
  }
  log(`reporty firmy: ${reports.length}`)
  const name = 'Přehled obchodu'
  const dashboards = (await api.get<{ items: S['Dashboard'][] }>(admin, '/v1/dashboards?visibility=company')).items
  if (dashboards.some((d) => d.name === name)) return
  const c = (report: string, x: number, y: number, w: number, h: number, extra: Partial<S['DashboardComponent']> = {}): S['DashboardComponent'] => ({ report_id: ids.get(report)!, x, y, w, h, ...extra })
  await api.post(admin, '/v1/dashboards', {
    name,
    description: 'Pipeline, vyhrané obchody a aktivity firmy, každý vidí jen svůj rozsah dat.',
    visibility: 'company',
    filter: {},
    components: [c('Otevřené obchody za měsíc', 0, 0, 4, 1, { period_field: null }), c('Pipeline podle fáze', 4, 0, 8, 2), c('Vyhrané obchody podle měsíce', 0, 1, 4, 2, { period_field: 'closed_at' }), c('Aktivity podle druhu', 4, 2, 8, 2)],
  })
  log(`nástěnka ${name}`)
}

async function main() {
  const started = Date.now()
  await users()
  await org()
  await reasonCodes()
  await pipelines()
  await definitions()
  await discountRules()
  await currencies()
  await accountsAndContacts()
  await deals()
  await leads()
  await activities()
  await tasks()
  await extras()
  await reportsAndDashboard()
  log(`hotovo za ${Math.round((Date.now() - started) / 1000)} s`)
}

main().catch((e: unknown) => {
  if (e instanceof ApiError) console.error(`[seed] chyba API: ${e.message}`)
  else console.error('[seed] chyba:', e)
  process.exit(1)
})
