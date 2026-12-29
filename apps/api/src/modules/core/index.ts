import { implement, replayById, type ModuleDefinition } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'
import { accountOperations } from './accounts.js'
import { contactOperations } from './contacts.js'
import { legalEntityOperations, userEntityTimeZone } from './legal-entities.js'
import { userEntityTimeZonePort } from '../org/ports.js'
import { calendarOperations } from './calendars.js'
import { calendarConfigKind, coreConfigRefs } from './config.js'
import { eraseContacts } from './erasure.js'
import { accountSearch, contactSearch } from './search.js'
import { accountLookup, accountReport, contactLookup, contactReport, legalEntityLookup } from './report.js'

// Fáze výmazu: moduly, které subjekt dohledávají podle údajů, mají nižší číslo,
// modul vlastnící subjekt je poslední (ADR-67). Jádro vlastní kontakty. Audit má fázi 4 před ním (ADR-89).
export const CORE_ERASURE_PHASE = 5

export const coreModule: ModuleDefinition = {
  id: 'core',
  category: 'domain',
  dependsOn: ['platform', 'i18n', 'org'],
  migrations: 'core',
  implements: [implement(userEntityTimeZonePort, userEntityTimeZone)],
  personalData: true,
  erasurePhase: CORE_ERASURE_PHASE,
  // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
  anonymization: {
    personal: {
      'core.accounts.ico': 'tax_id',
      'core.accounts.custom': { custom: 'account' },
      'core.accounts.dic': 'tax_id',
      'core.accounts.name': 'company',
      'core.contacts.custom': { custom: 'contact' },
      'core.contacts.email': 'email',
      'core.contacts.first_name': 'first_name',
      'core.contacts.last_name': 'last_name',
      'core.contacts.phone': 'phone',
    },
    safe: [
      'core.legal_entities.country',
      'core.legal_entities.currency',
      'core.work_calendars.country',
      'core.accounts.erp_id',
      'core.accounts.origin_id',
      'core.accounts.origin_object',
      'core.accounts.origin_system',
      'core.accounts.status',
      'core.contacts.master_source',
      'core.contacts.origin_id',
      'core.contacts.origin_object',
      'core.contacts.origin_system',
      'core.contacts.preferred_locale',
      'core.contacts.status',
      'core.legal_entities.default_locale',
      'core.legal_entities.name',
      'core.legal_entities.status',
      'core.legal_entities.time_zone',
      'core.work_calendars.code',
      'core.work_calendars.holidays',
      'core.work_calendars.name',
      'core.work_calendars.name_translations',
      'core.work_calendars.region',
      'core.work_calendars.status',
      'core.work_calendars.weekdays',
      'core.work_calendars.work_end',
      'core.work_calendars.work_start',
    ],
  },
  erase: eraseContacts,
  search: [accountSearch, contactSearch],
  reportSources: [accountReport, contactReport],
  reportLookups: [accountLookup, contactLookup, legalEntityLookup],
  // Opakování podle klíče idempotence čte aktuální stav záznamu (ADR-142).
  replays: {
    createAccount: replayById('getAccount'),
    archiveAccount: replayById('getAccount'),
    createContact: replayById('getContact'),
    archiveContact: replayById('getContact'),
    createWorkCalendar: replayById('getWorkCalendar'),
  },
  operations: { ...accountOperations, ...contactOperations, ...legalEntityOperations, ...calendarOperations },
  // Pracovní kalendáře v balíčku konfigurace (ADR-211).
  configKinds: [calendarConfigKind],
  configRefs: coreConfigRefs,
}

// Veřejné API jádra pro ostatní moduly (ADR-35). Jiné moduly do schématu core nepíšou.
// locked je zámek běžící žádosti o výmaz (ADR-83), anonymized dokončená anonymizace (ADR-59). Firma se neanonymizuje.
// mergedIntoId je záznam, do kterého byl tento sloučen (ADR-68). Na sloučený záznam nová data nevznikají, zápis volající
// odmítne s 409 conflict, protože sloučení přesunulo odkazy na přeživší jen jednou (ADR-172).
// legalEntityId je právní subjekt záznamu, výchozí subjekt navázaného záznamu při jeho založení (ADR-176).
export type RecordState = { exists: boolean; active: boolean; locked: boolean; anonymized: boolean; mergedIntoId: string | null; ownerId: string | null; legalEntityId: string | null }

async function readAccountState(db: Db | Tx, id: string, forShare: boolean): Promise<RecordState> {
  let q = db.selectFrom('core.accounts').select(['status', 'merged_into_id', 'owner_id', 'legal_entity_id']).where('id', '=', id)
  if (forShare) q = q.forShare()
  const r = await q.executeTakeFirst()
  return { exists: !!r, active: !!r && r.status === 'active' && !r.merged_into_id, locked: false, anonymized: false, mergedIntoId: r?.merged_into_id ?? null, ownerId: r?.owner_id ?? null, legalEntityId: r?.legal_entity_id ?? null }
}

export async function accountState(db: Db | Tx, id: string): Promise<RecordState> {
  return readAccountState(db, id, false)
}

// Stav firmy pro zápis navázaných dat (aktivita, příloha, úkol, obchod, konverze, vazba). Sdílený zámek řádku platí do konce
// transakce zápisu, takže souběžné sloučení firmy počká a přesune i nově zapsaná data, nebo zápis uvidí sloučení a odmítne (ADR-172).
export async function accountForWrite(tx: Tx, id: string): Promise<RecordState> {
  return readAccountState(tx, id, true)
}

async function readContactState(db: Db | Tx, id: string, forShare: boolean): Promise<RecordState> {
  let q = db.selectFrom('core.contacts').select(['status', 'merged_into_id', 'erasure_pending', 'anonymized_at', 'owner_id', 'legal_entity_id']).where('id', '=', id)
  if (forShare) q = q.forShare()
  const r = await q.executeTakeFirst()
  return {
    ownerId: r?.owner_id ?? null,
    legalEntityId: r?.legal_entity_id ?? null,
    exists: !!r,
    active: !!r && r.status === 'active' && !r.merged_into_id && !r.anonymized_at,
    locked: !!r?.erasure_pending,
    anonymized: !!r?.anonymized_at,
    mergedIntoId: r?.merged_into_id ?? null,
  }
}

export async function contactState(db: Db | Tx, id: string): Promise<RecordState> {
  return readContactState(db, id, false)
}

// Stav kontaktu pro zápis navázaných dat (aktivita, příloha, obchod, konverze, vazba, ADR-89, ADR-170). Sdílený zámek řádku
// platí do konce transakce zápisu. Zámek výmazu, anonymizace i sloučení kontakt mění, takže počkají, až zápis skončí, a zápis
// souběžný s nimi uvidí jejich výsledek. Nestačí předběžná kontrola: zápis by jinak mohl projít těsně po anonymizaci
// nebo po sloučení (ADR-172).
export async function contactForWrite(tx: Tx, id: string): Promise<RecordState> {
  return readContactState(tx, id, true)
}

export { insertAccount, importAccount, accountsByOrigin } from './accounts.js'
export { insertContact, importContact, contactsByOrigin, contactOrigins, type ImportedContactState } from './contacts.js'
export { mergeAccounts, mergeContacts } from './merge.js'
export { defaultLegalEntityId, resolveLegalEntity } from './legal-entities.js'
export { calendarSpec, legalEntityCalendar, CZECH_CALENDAR_ID } from './calendars.js'
export { contactNode, contactsMergedInto, setContactsErasurePending, ANONYMIZED, type ContactNode } from './erasure.js'

// ---------- vyhledávání pro deduplikaci (ADR-68) ----------

export type Match = { id: string; score: number }

// Název firmy bez právní formy, interpunkce a rozdílů velikosti písmen.
export function normalizeCompanyName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\b(spol\.?\s*s\s*r\.?\s*o\.?|s\.?\s*r\.?\s*o\.?|a\.?\s*s\.?|v\.?\s*o\.?\s*s\.?|k\.?\s*s\.?|z\.?\s*s\.?|o\.?\s*p\.?\s*s\.?|se)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

export async function accountSnapshot(db: Db | Tx, id: string) {
  return db.selectFrom('core.accounts').select(['id', 'name', 'ico', 'owner_id', 'status', 'merged_into_id']).where('id', '=', id).executeTakeFirst()
}

export async function accountMatches(db: Db | Tx, id: string): Promise<Match[]> {
  const a = await accountSnapshot(db, id)
  if (!a) return []
  const key = normalizeCompanyName(a.name)
  if (!key) return []
  const others = await db.selectFrom('core.accounts').select(['id', 'name']).where('status', '=', 'active').where('merged_into_id', 'is', null).where('id', '!=', id).execute()
  return others.filter((o) => normalizeCompanyName(o.name) === key).map((o) => ({ id: o.id, score: 0.8 }))
}

export async function contactSnapshot(db: Db | Tx, id: string) {
  return db.selectFrom('core.contacts').select(['id', 'first_name', 'last_name', 'email', 'phone', 'owner_id']).where('id', '=', id).executeTakeFirst()
}

export async function contactMatches(db: Db | Tx, id: string): Promise<Match[]> {
  const c = await contactSnapshot(db, id)
  if (!c || (!c.email && !c.phone)) return []
  const rows = await db
    .selectFrom('core.contacts')
    .select(['id', 'email', 'phone'])
    .where('status', '=', 'active')
    .where('merged_into_id', 'is', null)
    .where('anonymized_at', 'is', null)
    .where('id', '!=', id)
    .where((eb) => eb.or([...(c.email ? [eb(eb.fn('lower', ['email']), '=', c.email.toLowerCase())] : []), ...(c.phone ? [eb('phone', '=', c.phone)] : [])]))
    .execute()
  return rows.map((r) => ({ id: r.id, score: c.email && r.email?.toLowerCase() === c.email.toLowerCase() ? 1 : 0.9 }))
}

// Názvy firem pro zobrazení u záznamů jiných modulů, například ve výsledcích hledání (ADR-112).
export async function accountNames(db: Db | Tx, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map()
  const rows = await db.selectFrom('core.accounts').select(['id', 'name']).where('id', 'in', ids).execute()
  return new Map(rows.map((r) => [r.id, r.name]))
}

export { accountSearch, contactSearch } from './search.js'
export { legalEntityCurrencies } from './report.js'
