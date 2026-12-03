import type { components } from './schema'

// Typy přímo z kontraktu, generované openapi-typescript. Kontrakt je jediný zdroj (ADR-103, ADR-111).
type S = components['schemas']
export type Account = S['Account']
export type AccountCreate = S['AccountCreate']
export type AccountUpdate = S['AccountUpdate']
export type Contact = S['Contact']
export type Deal = S['Deal']
export type User = S['User']
export type Problem = S['Problem']
export type MessageBundle = S['MessageBundle']
export type Page<T> = { items: T[]; next_cursor?: string | null }
export type SearchType = S['SearchType']
export type SearchHit = S['SearchHit']
export type SearchResults = S['SearchResults']
export type Pipeline = S['Pipeline']
export type Stage = Pipeline['stages'][number]
export type DealStageChange = S['DealStageChange']
export type DealHistoryEntry = S['DealHistoryEntry']
export type ReasonCode = S['ReasonCode']
export type Policies = S['Policies']
