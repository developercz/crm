import type { Pool } from '../../../platform/quota.js'

// Rozhraní adaptéru zdroje importu (ADR-143). Adaptér čte zdroj po stránkách a vrací záznamy v neutrální podobě,
// mapování na CRM a zápis dělá modul import stejně pro všechny zdroje. Rozhraní unese HubSpot (C6), Salesforce (C7)
// i export CSV (C9): kurzor je neprůhledný token adaptéru, vazby jsou id záznamů zdroje a polymorfní vazby
// se řeší podle druhu záznamu, ne podle tvaru id.

export type ImportObject = 'accounts' | 'contacts' | 'leads' | 'deals' | 'activities' | 'tasks'
export const IMPORT_OBJECTS: readonly ImportObject[] = ['accounts', 'contacts', 'leads', 'deals', 'activities', 'tasks']

// closed a won uvádí zdroj, null když je nezná (HubSpot výhru u fáze neuvádí).
export type SourceStage = { id: string; label: string; archived: boolean; closed: boolean | null; won: boolean | null; probability: number | null }
export type SourcePipeline = { id: string; label: string; archived: boolean; stages: SourceStage[] }
export type SourceOwner = { id: string; name: string | null; email: string | null; archived: boolean }

// Vlastnost objektu zdroje pro mapování na vlastní pole (ADR-204). type je typ ve zdroji.
export type SourceProperty = { name: string; label: string; type: string; options: { value: string; label: string }[] }
// Druhy záznamů s vlastními poli. U HubSpotu mají leady vlastnosti kontaktů (ADR-160).
export type SourcePropertyObject = 'accounts' | 'contacts' | 'leads' | 'deals'
export type SourceProperties = Record<SourcePropertyObject, SourceProperty[]>

// Katalog zdroje pro mapování. Načítá se živě a neukládá se. properties jen na vyžádání (CatalogCall.properties), běh je nepotřebuje.
export type SourceCatalog = { accountId: string; currency: string | null; dealPipelines: SourcePipeline[]; leadPipelines: SourcePipeline[]; owners: SourceOwner[]; properties?: SourceProperties }

// Vazby záznamu na jiné záznamy zdroje podle druhu. Pořadí je pořadí zdroje, primární vazba první.
export type SourceLinks = { accounts: string[]; contacts: string[]; deals: string[]; leads: string[] }

// object je název objektu ve zdroji a s id tvoří původ záznamu v CRM. custom nese surové hodnoty vlastností zdroje
// z mapování vlastních polí (ReadOptions.customProperties) jako text, převod podle metadat dělá modul import (ADR-204).
// locale nese surovou hodnotu vlastnosti jazyka komunikace z mapování (ReadOptions.localeProperties), převod na BCP 47 dělá
// modul import (ADR-253).
type Base = { object: string; id: string; ownerId: string | null; custom?: Record<string, string | null>; locale?: string | null }
export type SourceAccount = Base & { kind: 'accounts'; name: string | null; ico: string | null }
export type SourceContact = Base & { kind: 'contacts'; firstName: string | null; lastName: string | null; email: string | null; phone: string | null; links: SourceLinks }
// Osoba leadu na záznamu zdroje: kontakt HubSpotu ve fázi životního cyklu lead (ADR-160) nebo Lead Salesforce.
export type SourcePerson = { firstName: string | null; lastName: string | null; email: string | null; phone: string | null; companyName: string | null }
// Převedený lead zdroje (Salesforce IsConverted). Nepřevádí se jako lead, jen jako odkaz z id leadu na kontakt, firmu
// a obchod, na které ve zdroji převedl, aby se aktivity s vazbou na lead navázaly na kontakt (ADR-143, C7).
export type SourceLeadConversion = { contactId: string | null; accountId: string | null; dealId: string | null }
export type SourceLead = Base & { kind: 'leads'; pipelineId: string | null; stageId: string | null; links: SourceLinks; person: SourcePerson; converted: SourceLeadConversion | null }
// closed a won jsou příznaky záznamu ve zdroji (Salesforce IsClosed, IsWon), null když je zdroj u záznamu neuvádí.
export type SourceDeal = Base & {
  kind: 'deals'
  name: string | null
  amount: string | null
  currency: string | null
  closeDate: string | null
  pipelineId: string | null
  stageId: string | null
  closed: boolean | null
  won: boolean | null
  links: SourceLinks
}
export type SourceActivity = Base & {
  kind: 'activities'
  activityKind: 'call' | 'email' | 'meeting' | 'note'
  occurredAt: Date | null
  subject: string | null
  body: string | null
  durationSeconds: number | null
  links: SourceLinks
}
export type SourceTask = Base & { kind: 'tasks'; title: string | null; dueAt: Date | null; open: boolean; links: SourceLinks }
export type SourceRecord = SourceAccount | SourceContact | SourceLead | SourceDeal | SourceActivity | SourceTask

// activitiesSince z rozsahu běhu adaptér smí použít k zúžení dotazu na zdroj, rozsah ale stejně ověřuje modul import.
// minRemainingApiRequests je rezerva denního limitu API zdroje (Salesforce), pod kterou adaptér vyhodí source_api_reserve.
// deadline je konec rozpočtu průchodu pracovníka (ms od epochy). Brána odchozích volání do něj čeká na limit zdroje
// a potom průchod ukončí bez chyby výjimkou OutboundDeferred (ADR-163).
// customProperties jsou vlastnosti zdroje z mapování vlastních polí podle druhu záznamu, adaptér je přečte navíc.
// localeProperties jsou vlastnosti zdroje s jazykem komunikace kontaktů a leadů z mapování (ADR-253).
export type ReadOptions = { signal: AbortSignal; icoProperty: string | null; activitiesSince: string; minRemainingApiRequests: number | null; deadline?: number; customProperties?: Partial<Record<SourcePropertyObject, string[]>>; localeProperties?: Partial<Record<'contacts' | 'leads', string | null>> }
// Pool volání katalogu: realtime pro operaci API, na kterou čeká admin, bulk pro pracovníka běhu (ADR-163).
export type CatalogCall = { pool: Pool; deadline?: number; properties?: boolean }
export type SourcePage = { records: SourceRecord[]; next: string | null }

export interface ImportAdapter {
  readonly source: string
  // Názvy objektů zdroje pro vazby podle druhu, například u HubSpotu companies pro firmy. S id vazby tvoří původ.
  readonly objectNames: Record<keyof SourceLinks, string>
  catalog(signal: AbortSignal, call?: CatalogCall): Promise<SourceCatalog>
  // Jedna stránka druhu záznamů od kurzoru. Archivované záznamy zdroje adaptér nevrací. next null znamená konec.
  readPage(object: ImportObject, cursor: string | null, options: ReadOptions): Promise<SourcePage>
}

// Chyba zdroje s kódem bez textu odpovědi, který může nést osobní údaje (ADR-142).
// transient znamená, že průchod lze opakovat později, ostatní kódy běh ukončí.
// source_api_reserve: zbývající volání API zdroje pod rezervou běhu. source_query_rejected: zdroj odmítl dotaz, například
// neznámé pole IČO nebo pole skryté integračnímu uživateli. source_job_failed a source_job_expired: úloha Bulk API selhala,
// byla přerušena nebo ji zdroj po sedmi dnech smazal.
export type SourceErrorCode =
  | 'source_unauthorized'
  | 'source_forbidden'
  | 'source_unavailable'
  | 'source_daily_limit'
  | 'source_api_reserve'
  | 'source_bad_response'
  | 'source_query_rejected'
  | 'source_job_failed'
  | 'source_job_expired'
  | 'source_timeout'
export class SourceError extends Error {
  constructor(
    readonly code: SourceErrorCode,
    readonly transient: boolean,
  ) {
    super(code)
  }
}
