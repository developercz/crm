import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { salesforceAdapter, salesforceId18, salesforceTime } from '../src/modules/import/adapters/salesforce.js'
import { SourceError, type ImportObject, type ReadOptions, type SourceActivity, type SourceDeal, type SourceLead, type SourcePage } from '../src/modules/import/adapters/types.js'
import { startFakeSalesforce, type FakeSalesforce } from './fake-salesforce.js'
import { testGateway } from './outbound-helpers.js'

// Adaptér Salesforce proti falešnému serveru podle ověřené dokumentace (ADR-143, C7). Bez databáze a bez skutečného API.
describe('adaptér Salesforce (ADR-143, C7)', () => {
  let sf: FakeSalesforce
  const slept: number[] = []
  // Adaptér volá zdroj přes bránu odchozích volání (ADR-163).
  const adapter = (over: { username?: string; privateKey?: string; pollBudgetMs?: number } = {}) => {
    const { gateway, sleep } = testGateway({ slept })
    return salesforceAdapter({
      loginUrl: sf.url,
      audience: 'https://login.salesforce.com',
      apiVersion: '68.0',
      clientId: sf.clientId,
      username: over.username ?? sf.username,
      privateKey: over.privateKey ?? sf.privateKey,
      requestTimeoutMs: 2000,
      pollBudgetMs: over.pollBudgetMs ?? 15_000,
      sleep,
      outbound: gateway,
    })
  }
  type Adapter = ReturnType<typeof adapter>
  const options = (over: { ico?: string | null; min?: number | null; since?: string } = {}) => ({ signal: new AbortController().signal, icoProperty: over.ico ?? null, activitiesSince: over.since ?? '2025-01-01', minRemainingApiRequests: over.min === undefined ? null : over.min })
  // Celý druh záznamů přes všechny stránky. Prázdná stránka s kurzorem znamená nedokončenou úlohu.
  const readAll = async (a: Adapter, object: ImportObject, opts: ReadOptions = options()) => {
    const pages: SourcePage[] = []
    let cursor: string | null = null
    do {
      const page: SourcePage = await a.readPage(object, cursor, opts)
      pages.push(page)
      cursor = page.next
    } while (cursor && pages.length < 50)
    return { pages, records: pages.flatMap((p) => p.records) }
  }
  const jobBodies = () => sf.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/jobs/query')).map((r) => JSON.parse(r.body) as { operation: string; query: string })

  beforeEach(async () => {
    slept.length = 0
    sf = await startFakeSalesforce({
      stages: [
        { ApiName: 'Prospecting', MasterLabel: 'Prospecting', IsActive: true, IsClosed: false, IsWon: false, DefaultProbability: 10 },
        { ApiName: 'Closed Won', MasterLabel: 'Closed Won', IsActive: true, IsClosed: true, IsWon: true, DefaultProbability: 100 },
        { ApiName: 'Closed Lost', MasterLabel: 'Closed Lost', IsActive: true, IsClosed: true, IsWon: false, DefaultProbability: 0 },
        { ApiName: 'Old', MasterLabel: 'Stará', IsActive: false, IsClosed: false, IsWon: false, DefaultProbability: null },
      ],
      leadStatuses: [
        { ApiName: 'Open - Not Contacted', MasterLabel: 'Open - Not Contacted', IsConverted: false },
        { ApiName: 'Closed - Converted', MasterLabel: 'Closed - Converted', IsConverted: true },
      ],
      users: [
        { Id: '005000000000001AAA', Name: 'Jana Nová', Email: 'jana@example.cz', IsActive: true },
        { Id: '005000000000002', Name: 'Petr Starý', Email: 'petr@example.cz', IsActive: false },
        { Id: '005000000000003AAA', Name: 'Integrace', Email: null, IsActive: true },
      ],
      queues: [{ Id: '00G000000000001AAA', Name: 'Fronta leadů', Email: null }],
      pageSize: 2,
    })
  })
  afterEach(async () => {
    await sf.close()
  })

  it('id na 18 znaků a časy Salesforce', () => {
    expect(salesforceId18('0015000000Gv7qJ')).toBe('0015000000Gv7qJAAR')
    expect(salesforceId18('001A0000006Vm9r')).toBe('001A0000006Vm9rIAC')
    expect(salesforceId18('0015000000Gv7qJAAR')).toBe('0015000000Gv7qJAAR')
    expect(salesforceId18(' ')).toBeNull()
    expect(salesforceTime('2026-03-01T10:15:00.000+0000')?.toISOString()).toBe('2026-03-01T10:15:00.000Z')
    expect(salesforceTime('2026-03-01T10:15:00.000Z')?.toISOString()).toBe('2026-03-01T10:15:00.000Z')
    expect(salesforceTime('2026-03-01')?.toISOString()).toBe('2026-03-01T00:00:00.000Z')
    expect(salesforceTime('nesmysl')).toBeNull()
  })

  it('katalog: organizace, měna, fáze s uzavřením, výhrou a pravděpodobností, stavy leadu bez převedených, uživatelé a fronty', async () => {
    const a = adapter()
    const c = await a.catalog(new AbortController().signal)
    expect(c.accountId).toBe(sf.orgId)
    expect(c.currency).toBe('CZK')
    expect(c.dealPipelines).toEqual([
      {
        id: 'Opportunity',
        label: 'Opportunity',
        archived: false,
        stages: [
          { id: 'Prospecting', label: 'Prospecting', archived: false, closed: false, won: false, probability: 0.1 },
          { id: 'Closed Won', label: 'Closed Won', archived: false, closed: true, won: true, probability: 1 },
          { id: 'Closed Lost', label: 'Closed Lost', archived: false, closed: true, won: false, probability: 0 },
          { id: 'Old', label: 'Stará', archived: true, closed: false, won: false, probability: null },
        ],
      },
    ])
    expect(c.leadPipelines).toEqual([{ id: 'Lead', label: 'Lead', archived: false, stages: [{ id: 'Open - Not Contacted', label: 'Open - Not Contacted', archived: false, closed: false, won: null, probability: null }] }])
    // Uživatelé po stránkách přes nextRecordsUrl, 15znakové id na 18 znaků, neaktivní jako archivovaný.
    expect(c.owners).toEqual([
      { id: '005000000000001AAA', name: 'Jana Nová', email: 'jana@example.cz', archived: false },
      { id: '005000000000002AAA', name: 'Petr Starý', email: 'petr@example.cz', archived: true },
      { id: '005000000000003AAA', name: 'Integrace', email: null, archived: false },
      { id: '00G000000000001AAA', name: 'Fronta leadů', email: null, archived: false },
    ])
    expect(sf.tokensIssued).toBe(1)
    // Fáze a uživatelé mají víc záznamů než stránka REST dotazu.
    expect(sf.requests.filter((r) => r.path.includes('/query/')).length).toBe(2)
    expect(sf.requests.filter((r) => r.path !== '/services/oauth2/token').every((r) => r.authorization === `Bearer ${sf.accessToken}`)).toBe(true)
    // Druhé volání použije stejný token.
    await a.catalog(new AbortController().signal)
    expect(sf.tokensIssued).toBe(1)
  })

  it('přihlášení JWT: odmítnuté tvrzení je source_unauthorized bez textu zdroje, prošlý token se jednou obnoví', async () => {
    const err = await adapter({ username: 'jiny@firma.example' }).catalog(new AbortController().signal).catch((e) => e)
    expect(err).toBeInstanceOf(SourceError)
    expect(err.code).toBe('source_unauthorized')
    expect(err.message).not.toContain('invalid')
    const a = adapter()
    await a.catalog(new AbortController().signal)
    sf.accessToken = 'novy-token'
    await a.catalog(new AbortController().signal)
    expect(sf.tokensIssued).toBe(2)
    const body = new URLSearchParams(sf.requests.filter((r) => r.path === '/services/oauth2/token').at(-1)!.body)
    expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const claims = JSON.parse(Buffer.from(body.get('assertion')!.split('.')[1]!, 'base64url').toString())
    expect(claims).toMatchObject({ iss: sf.clientId, sub: sf.username, aud: 'https://login.salesforce.com' })
    expect(claims.exp - Date.now() / 1000).toBeLessThanOrEqual(181)
  })

  it('token jen na adresu se stejným původem nebo hostitele Salesforce', async () => {
    sf.scripted.push({ pathIncludes: '/services/oauth2/token', status: 200, body: { access_token: 'x', instance_url: 'https://evil.example', token_type: 'Bearer' } })
    expect((await adapter().catalog(new AbortController().signal).catch((e) => e)).code).toBe('source_bad_response')
  })

  it('firmy přes Bulk API 2.0: úloha, čekání na dokončení, části s lokátorem, CSV s uvozovkami a zalomením, IČO a bez osobních firem', async () => {
    sf.describe.Account = ['Id', 'Name', 'OwnerId', 'ICO__c', 'IsPersonAccount']
    sf.objects.Account = [
      { Id: '0015000000Gv7qJ', Name: 'Alfa, s.r.o.', OwnerId: '005000000000001AAA', ICO__c: '12345678', IsPersonAccount: false },
      { Id: '001000000000002AAA', Name: 'Beta "B"\nřádek', OwnerId: '005000000000001AAA', ICO__c: null, IsPersonAccount: false },
      { Id: '001000000000003AAA', Name: 'Gama', OwnerId: null, ICO__c: null, IsPersonAccount: false },
      { Id: '001000000000004AAA', Name: 'Jan Osobní', OwnerId: '005000000000001AAA', ICO__c: null, IsPersonAccount: true },
    ]
    sf.nextJobStates = ['InProgress', 'InProgress']
    const { pages, records } = await readAll(adapter(), 'accounts', options({ ico: 'ICO__c' }))
    expect(records).toEqual([
      { kind: 'accounts', object: 'Account', id: '0015000000Gv7qJAAR', ownerId: '005000000000001AAA', name: 'Alfa, s.r.o.', ico: '12345678' },
      { kind: 'accounts', object: 'Account', id: '001000000000002AAA', ownerId: '005000000000001AAA', name: 'Beta "B"\nřádek', ico: null },
      { kind: 'accounts', object: 'Account', id: '001000000000003AAA', ownerId: null, name: 'Gama', ico: null },
    ])
    expect(pages.length).toBe(2)
    expect(pages[0]!.next).toMatch(/^sf1:0:750[a-f0-9]+:.+$/)
    expect(pages[1]!.next).toBeNull()
    expect(jobBodies()).toEqual([{ operation: 'query', query: 'SELECT Id, Name, OwnerId, ICO__c FROM Account WHERE IsPersonAccount = false', contentType: 'CSV', columnDelimiter: 'COMMA', lineEnding: 'LF' }])
    expect(slept).toEqual([1000, 2000])
    const results = sf.requests.filter((r) => r.path.endsWith('/results'))
    expect(results.map((r) => r.query.maxRecords)).toEqual(['500', '500'])
    expect(results[0]!.query.locator).toBeUndefined()
    expect(results[1]!.query.locator).toBeTruthy()
  })

  it('vlastnosti z mapování vlastních polí: přečtou se navíc bez opakování pole, neznámé pole odmítne dotaz, katalog je nabídne (ADR-204)', async () => {
    sf.describe.Account = ['Id', 'Name', 'OwnerId', 'Industry', 'Rating__c']
    sf.describe.Lead = ['Id', 'Status', 'Budget__c']
    sf.describe.Opportunity = [...sf.describe.Opportunity!, 'Budget__c']
    sf.objects.Account = [{ Id: '001000000000001AAA', Name: 'Alfa', OwnerId: null, Industry: 'Energy', Rating__c: null }]
    const custom = { accounts: ['Industry', 'Rating__c', 'Name'] }
    const { records } = await readAll(adapter(), 'accounts', { ...options(), customProperties: custom })
    expect(records).toEqual([{ kind: 'accounts', object: 'Account', id: '001000000000001AAA', ownerId: null, name: 'Alfa', ico: null, custom: { Industry: 'Energy', Rating__c: null, Name: 'Alfa' } }])
    expect(jobBodies()[0]!.query).toBe('SELECT Id, Name, OwnerId, Industry, Rating__c FROM Account')
    // Lead plán describe nemá, s vlastnostmi z mapování ho přečte a neznámé pole odmítne před založením úlohy.
    expect((await adapter().readPage('leads', null, { ...options(), customProperties: { leads: ['Neni__c'] } }).catch((e) => e)).code).toBe('source_query_rejected')
    expect((await adapter().readPage('deals', null, { ...options(), customProperties: { deals: ['Budget__c, Id FROM User'] } }).catch((e) => e)).code).toBe('source_query_rejected')
    expect(jobBodies()).toHaveLength(1)
    const describeBefore = sf.requests.filter((r) => r.path.endsWith('/describe')).length
    // Běh vlastnosti nepotřebuje, katalog je přečte jen na vyžádání (nastavení mapování).
    expect((await adapter().catalog(new AbortController().signal)).properties).toBeUndefined()
    expect(sf.requests.filter((r) => r.path.endsWith('/describe')).length).toBe(describeBefore)
    sf.describe.Contact = [...sf.describe.Contact!]
    const c = await adapter().catalog(new AbortController().signal, { pool: 'realtime', properties: true })
    expect(c.properties!.accounts.map((p) => p.name)).toEqual(['Id', 'Industry', 'Name', 'OwnerId', 'Rating__c'])
    expect(c.properties!.leads.map((p) => p.name)).toEqual(['Budget__c', 'Id', 'Status'])
  })

  it('pole IČO, které zdroj nemá nebo není platný název, odmítne dotaz před založením úlohy', async () => {
    expect((await adapter().readPage('accounts', null, options({ ico: 'ICO__c' })).catch((e) => e)).code).toBe('source_query_rejected')
    sf.describe.Account = ['Id', 'Name', 'OwnerId', 'Name, Id FROM User']
    expect((await adapter().readPage('accounts', null, options({ ico: 'Name, Id FROM User' })).catch((e) => e)).code).toBe('source_query_rejected')
    expect(jobBodies()).toEqual([])
  })

  it('úloha, která čeká déle než rozpočet, vrátí prázdnou stránku se stejnou úlohou a další čtení pokračuje', async () => {
    sf.objects.Account = [{ Id: '001000000000001AAA', Name: 'Alfa', OwnerId: null }]
    sf.nextJobStates = ['InProgress', 'InProgress', 'InProgress']
    const a = adapter({ pollBudgetMs: 2500 })
    const first = await a.readPage('accounts', null, options())
    expect(first.records).toEqual([])
    expect(first.next).toMatch(/^sf1:0:750[a-f0-9]+:$/)
    const second = await a.readPage('accounts', first.next, options())
    expect(second.records.map((r) => r.id)).toEqual(['001000000000001AAA'])
    expect(second.next).toBeNull()
    expect(jobBodies().length).toBe(1)
  })

  it('selhaná nebo přerušená úloha je source_job_failed, smazaná úloha source_job_expired', async () => {
    sf.nextJobStates = ['InProgress', 'Failed']
    expect((await adapter().readPage('accounts', null, options()).catch((e) => e)).code).toBe('source_job_failed')
    sf.nextJobStates = ['Aborted']
    expect((await adapter().readPage('accounts', null, options()).catch((e) => e)).code).toBe('source_job_failed')
    expect((await adapter().readPage('accounts', 'sf1:0:750000000000000AAA:', options()).catch((e) => e)).code).toBe('source_job_expired')
    expect((await adapter().readPage('accounts', 'jiny-kurzor', options()).catch((e) => e)).code).toBe('source_bad_response')
  })

  it('rezerva denního limitu: před úlohou podle prostředku limitů, mezi částmi podle Sforce-Limit-Info', async () => {
    sf.objects.Account = [1, 2, 3, 4, 5].map((i) => ({ Id: `00100000000000${i}AAA`, Name: `F${i}`, OwnerId: null }))
    sf.limits.remaining = 1000
    expect((await adapter().readPage('accounts', null, options({ min: 5000 })).catch((e) => e)).code).toBe('source_api_reserve')
    expect(jobBodies()).toEqual([])
    const a = adapter()
    const first = await a.readPage('accounts', null, options({ min: 990 }))
    expect(first.records.length).toBe(2)
    expect(sf.requests.filter((r) => r.path.endsWith('/limits')).length).toBe(2)
    // Pokles pod rezervu ukáže hlavička odpovědi další části. Prostředek limitů se mezi částmi znovu nečte.
    sf.limits.remaining = 980
    const second = await a.readPage('accounts', first.next, options({ min: 990 }))
    expect(second.records.length).toBe(2)
    expect((await a.readPage('accounts', second.next, options({ min: 990 })).catch((e) => e)).code).toBe('source_api_reserve')
    expect(sf.requests.filter((r) => r.path.endsWith('/limits')).length).toBe(2)
  })

  it('vyčerpaný denní limit organizace je source_daily_limit, chyby 5xx se opakují', async () => {
    sf.scripted.push({ pathIncludes: '/query', status: 503, body: [{ errorCode: 'SERVER_UNAVAILABLE', message: 'x' }] }, { pathIncludes: '/query', status: 500, body: [] })
    const c = await adapter().catalog(new AbortController().signal)
    expect(c.accountId).toBe(sf.orgId)
    expect(slept).toEqual([1000, 2000])
    sf.limits.remaining = 0
    expect((await adapter().catalog(new AbortController().signal).catch((e) => e)).code).toBe('source_daily_limit')
  })

  it('jazyk komunikace z vlastního pole organizace: Contact ani Lead standardní pole jazyka nemají, neznámé pole odmítne dotaz (ADR-253)', async () => {
    sf.describe.Contact = [...sf.describe.Contact!, 'Language__c']
    sf.describe.Lead = ['Id', 'FirstName', 'LastName', 'Company', 'Email', 'Phone', 'MobilePhone', 'Status', 'OwnerId', 'IsConverted', 'ConvertedContactId', 'ConvertedAccountId', 'ConvertedOpportunityId', 'Language__c']
    sf.objects.Contact = [{ Id: '003000000000001AAA', FirstName: 'Eva', LastName: 'Malá', Email: null, Phone: null, MobilePhone: null, AccountId: null, OwnerId: null, Language__c: 'en_US' }]
    sf.objects.Lead = [{ Id: '00Q000000000001AAA', FirstName: 'Jan', LastName: 'Lead', Company: 'Alfa', Email: null, Phone: null, MobilePhone: null, Status: 'Open - Not Contacted', OwnerId: null, IsConverted: false, ConvertedContactId: null, ConvertedAccountId: null, ConvertedOpportunityId: null, Language__c: 'Čeština' }]
    const locale = { contacts: 'Language__c', leads: 'Language__c' }
    const contacts = (await readAll(adapter(), 'contacts', { ...options(), localeProperties: locale })).records
    expect(contacts[0]).toMatchObject({ kind: 'contacts', locale: 'en_US' })
    const leads = (await readAll(adapter(), 'leads', { ...options(), localeProperties: locale })).records
    expect(leads[0]).toMatchObject({ kind: 'leads', locale: 'Čeština' })
    expect(jobBodies().map((b) => b.query)).toEqual([
      expect.stringMatching(/^SELECT Id, FirstName, LastName, Email, Phone, MobilePhone, AccountId, OwnerId, Language__c FROM Contact/),
      'SELECT Id, FirstName, LastName, Company, Email, Phone, MobilePhone, Status, OwnerId, IsConverted, ConvertedContactId, ConvertedAccountId, ConvertedOpportunityId, Language__c FROM Lead',
    ])
    // Bez mapování jazyka záznam vlastnost locale nenese a dotaz pole nečte.
    expect((await readAll(adapter(), 'contacts')).records[0]).not.toHaveProperty('locale')
    expect((await adapter().readPage('contacts', null, { ...options(), localeProperties: { contacts: 'Neni__c' } }).catch((e) => e)).code).toBe('source_query_rejected')
  })

  it('leady: otevřený s osobou a stavem, převedený jako odkaz na kontakt, firmu a obchod', async () => {
    sf.objects.Lead = [
      { Id: '00Q000000000001AAA', FirstName: 'Eva', LastName: 'Malá', Company: 'Alfa', Email: 'eva@example.cz', Phone: null, MobilePhone: '777 123 456', Status: 'Open - Not Contacted', OwnerId: '00G000000000001AAA', IsConverted: false, ConvertedContactId: null, ConvertedAccountId: null, ConvertedOpportunityId: null },
      { Id: '00Q000000000002AAA', FirstName: 'Petr', LastName: 'Převedený', Company: 'Beta', Email: null, Phone: null, MobilePhone: null, Status: 'Closed - Converted', OwnerId: '005000000000001AAA', IsConverted: true, ConvertedContactId: '003000000000001', ConvertedAccountId: '001000000000001AAA', ConvertedOpportunityId: null },
    ]
    const leads = (await readAll(adapter(), 'leads')).records as SourceLead[]
    expect(leads[0]).toMatchObject({ object: 'Lead', ownerId: '00G000000000001AAA', pipelineId: 'Lead', stageId: 'Open - Not Contacted', person: { firstName: 'Eva', lastName: 'Malá', email: 'eva@example.cz', phone: '777 123 456', companyName: 'Alfa' }, converted: null })
    expect(leads[1]!.converted).toEqual({ contactId: '003000000000001AAA', accountId: '001000000000001AAA', dealId: null })
    expect(jobBodies()[0]!.query).toBe('SELECT Id, FirstName, LastName, Company, Email, Phone, MobilePhone, Status, OwnerId, IsConverted, ConvertedContactId, ConvertedAccountId, ConvertedOpportunityId FROM Lead')
  })

  it('obchody: jen otevřené, příznaky IsClosed a IsWon, měna záznamu jen v organizaci s více měnami', async () => {
    sf.objects.Opportunity = [
      { Id: '006000000000001AAA', Name: 'Dodávka', Amount: '1500.5', CloseDate: '2027-03-31', StageName: 'Prospecting', IsClosed: false, IsWon: false, AccountId: '001000000000001AAA', OwnerId: '005000000000001AAA', CurrencyIsoCode: 'EUR' },
      { Id: '006000000000002AAA', Name: 'Vyhraný', Amount: '10', CloseDate: '2026-01-31', StageName: 'Closed Won', IsClosed: true, IsWon: true, AccountId: '001000000000001AAA', OwnerId: '005000000000001AAA', CurrencyIsoCode: 'CZK' },
    ]
    let deals = (await readAll(adapter(), 'deals')).records as SourceDeal[]
    expect(deals).toEqual([
      {
        kind: 'deals',
        object: 'Opportunity',
        id: '006000000000001AAA',
        ownerId: '005000000000001AAA',
        name: 'Dodávka',
        amount: '1500.5',
        currency: null,
        closeDate: '2027-03-31',
        pipelineId: 'Opportunity',
        stageId: 'Prospecting',
        closed: false,
        won: false,
        links: { accounts: ['001000000000001AAA'], contacts: [], deals: [], leads: [] },
      },
    ])
    sf.describe.Opportunity = [...sf.describe.Opportunity!, 'CurrencyIsoCode']
    deals = (await readAll(adapter(), 'deals')).records as SourceDeal[]
    expect(deals[0]!.currency).toBe('EUR')
    expect(jobBodies().map((b) => b.query)).toEqual([
      'SELECT Id, Name, Amount, CloseDate, StageName, IsClosed, IsWon, AccountId, OwnerId FROM Opportunity WHERE IsClosed = false',
      'SELECT Id, Name, Amount, CloseDate, StageName, IsClosed, IsWon, AccountId, OwnerId, CurrencyIsoCode FROM Opportunity WHERE IsClosed = false',
    ])
  })

  it('aktivity: uzavřené úkoly a události přes queryAll včetně archivovaných, od data rozsahu, polymorfní vazby WhoId a WhatId', async () => {
    const task = (id: string, extra: Record<string, string | number | boolean | null>) => ({ Id: id, Subject: 'Předmět', Description: null, ActivityDate: null, CreatedDate: '2026-02-01T08:00:00.000+0000', TaskSubtype: 'Task', CallDurationInSeconds: null, WhoId: null, WhatId: null, AccountId: null, OwnerId: '005000000000001AAA', IsDeleted: false, IsClosed: true, IsRecurrence: false, ...extra })
    sf.objects.Task = [
      task('00T000000000001AAA', { TaskSubtype: 'Call', ActivityDate: '2026-03-01', CallDurationInSeconds: 95, WhoId: '003000000000001AAA', WhatId: '006000000000001AAA', AccountId: '001000000000001AAA' }),
      task('00T000000000002AAA', { TaskSubtype: 'Email', WhoId: '00Q000000000002AAA' }),
      task('00T000000000003AAA', { ActivityDate: '2023-01-01' }),
      task('00T000000000004AAA', { IsDeleted: true }),
      task('00T000000000005AAA', { IsClosed: false, ActivityDate: '2026-05-01' }),
    ]
    sf.objects.Event = [
      { Id: '00U000000000001AAA', Subject: 'Schůzka', Description: 'Agenda', StartDateTime: '2026-04-02T09:00:00.000+0000', EndDateTime: '2026-04-02T10:30:00.000+0000', DurationInMinutes: 90, ActivityDate: '2026-04-02', WhoId: null, WhatId: '001000000000001AAA', AccountId: '001000000000001AAA', OwnerId: '005000000000001AAA', IsDeleted: false, IsChild: false, IsRecurrence: false },
      { Id: '00U000000000002AAA', Subject: 'Kopie pro pozvaného', Description: null, StartDateTime: '2026-04-02T09:00:00.000+0000', EndDateTime: null, DurationInMinutes: 90, ActivityDate: '2026-04-02', WhoId: null, WhatId: null, AccountId: null, OwnerId: '005000000000003AAA', IsDeleted: false, IsChild: true, IsRecurrence: false },
    ]
    const { pages, records } = await readAll(adapter(), 'activities', options({ since: '2025-01-01' }))
    const acts = records as SourceActivity[]
    expect(acts.map((a) => [a.object, a.id, a.activityKind])).toEqual([
      ['Task', '00T000000000001AAA', 'call'],
      ['Task', '00T000000000002AAA', 'email'],
      ['Event', '00U000000000001AAA', 'meeting'],
    ])
    expect(acts[0]).toMatchObject({ occurredAt: new Date('2026-03-01T00:00:00Z'), durationSeconds: 95, links: { contacts: ['003000000000001AAA'], leads: ['003000000000001AAA'], accounts: ['006000000000001AAA', '001000000000001AAA'], deals: ['006000000000001AAA'] } })
    expect(acts[1]!.occurredAt).toEqual(new Date('2026-02-01T08:00:00Z'))
    expect(acts[2]).toMatchObject({ occurredAt: new Date('2026-04-02T09:00:00Z'), durationSeconds: 5400, subject: 'Schůzka', body: 'Agenda' })
    expect(pages.map((p) => p.next?.replace(/750[a-f0-9]+/, 'JOB') ?? null)).toEqual(['sf1:1::', null])
    expect(jobBodies().map((b) => b.operation)).toEqual(['queryAll', 'queryAll'])
    expect(jobBodies()[0]!.query).toContain('(ActivityDate >= 2025-01-01 OR (ActivityDate = null AND CreatedDate >= 2025-01-01T00:00:00Z))')
  })

  it('úkoly: jen otevřené s termínem z ActivityDate', async () => {
    sf.objects.Task = [
      { Id: '00T000000000005AAA', Subject: 'Zavolat zpět', ActivityDate: '2027-01-15', IsClosed: false, IsDeleted: false, IsRecurrence: false, WhoId: '00Q000000000001AAA', WhatId: null, AccountId: null, OwnerId: '005000000000001AAA' },
      { Id: '00T000000000006AAA', Subject: 'Hotový', ActivityDate: '2026-01-15', IsClosed: true, IsDeleted: false, IsRecurrence: false, WhoId: null, WhatId: null, AccountId: null, OwnerId: '005000000000001AAA' },
    ]
    const { records } = await readAll(adapter(), 'tasks')
    expect(records).toEqual([
      { kind: 'tasks', object: 'Task', id: '00T000000000005AAA', ownerId: '005000000000001AAA', title: 'Zavolat zpět', dueAt: new Date('2027-01-15T00:00:00Z'), open: true, links: { contacts: ['00Q000000000001AAA'], leads: ['00Q000000000001AAA'], accounts: [], deals: [] } },
    ])
  })
})
