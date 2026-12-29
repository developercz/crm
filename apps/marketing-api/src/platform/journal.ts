import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import type { S3JournalConfig } from './config.js'

// Deníky souhlasů a výmazů v samostatných bucketech jen pro zápis (ADR-148, ADR-225 bod 5, ADR-227 bod 3, ADR-243, ADR-244).
// Aplikace má klíč jen pro zápis, nástroj obnovy klíč jen pro čtení. Položka se před zápisem i před uplatněním ověří
// proti schématu v repozitáři, neplatná položka zastaví běh.

export interface JournalWriter {
  put(key: string, body: Buffer): Promise<void>
}

export interface JournalReader {
  list(prefix: string, startAfter: string): AsyncIterable<string>
  get(key: string): Promise<Buffer>
}

export type JournalName = 'consent' | 'erasure'

export function s3Journal(cfg: S3JournalConfig): JournalWriter & JournalReader {
  const client = new S3Client({
    region: cfg.region,
    forcePathStyle: cfg.forcePathStyle,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    ...(cfg.endpoint ? { endpoint: cfg.endpoint } : {}),
  })
  return {
    async put(key, body) {
      // Kontrolní součet SHA-256 ověří úložiště, poškozený zápis neprojde (ADR-129). Klíč obsahuje id položky, nic se nepřepisuje.
      await client.send(new PutObjectCommand({ Bucket: cfg.bucket, Key: key, Body: body, ContentType: 'application/json', ChecksumSHA256: createHash('sha256').update(body).digest('base64') }))
    },
    async *list(prefix, startAfter) {
      let token: string | undefined
      do {
        const r = await client.send(new ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: prefix, ...(token ? { ContinuationToken: token } : { StartAfter: startAfter }) }))
        for (const o of r.Contents ?? []) if (o.Key) yield o.Key
        token = r.IsTruncated ? r.NextContinuationToken : undefined
      } while (token)
    },
    async get(key) {
      const r = await client.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key }))
      return Buffer.from(await r.Body!.transformToByteArray())
    },
  }
}

const SCHEMA_FILES: Record<JournalName, string> = { consent: 'consent-journal-entry.v1.json', erasure: 'erasure-journal-entry.v1.json' }

export function journalValidators(dir: string): Record<JournalName, ValidateFunction> {
  const ajv = new Ajv2020({ strict: true, allErrors: true })
  addFormats.default(ajv)
  const load = (n: JournalName) => ajv.compile(JSON.parse(readFileSync(join(dir, SCHEMA_FILES[n]), 'utf8')))
  return { consent: load('consent'), erasure: load('erasure') }
}

// Klíč položky: tenant, den a čas, aby šel seznam číst od bodu obnovy v pořadí.
export function journalKey(tenantId: string, occurredAt: Date, entryId: string): string {
  const iso = occurredAt.toISOString()
  return `${tenantId}/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.replace(/[-:.]/g, '')}-${entryId}.json`
}

// Začátek čtení od dne bodu obnovy. Položky téhož dne starší než bod obnovy se vyřadí podle occurred_at.
export function journalStartAfter(tenantId: string, since: Date): string {
  const iso = since.toISOString()
  return `${tenantId}/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/`
}

export class JournalRejected extends Error {}

export class Journals {
  constructor(
    private readonly writers: Record<JournalName, JournalWriter>,
    private readonly validators: Record<JournalName, ValidateFunction>,
    private readonly observe: (journal: JournalName, outcome: 'written' | 'failed' | 'invalid') => void = () => {},
  ) {}

  // Zápis položky. Neplatná položka je chyba programu, selhání úložiště hlásí JournalRejected a změna se nepotvrdí.
  async write(journal: JournalName, entry: { tenant_id: string; occurred_at: string; entry_id: string; [key: string]: unknown }): Promise<string> {
    if (!this.validators[journal](entry)) {
      this.observe(journal, 'invalid')
      throw new Error(`Položka deníku ${journal} neodpovídá schématu: ${JSON.stringify(this.validators[journal].errors)}`)
    }
    const key = journalKey(entry.tenant_id, new Date(entry.occurred_at), entry.entry_id)
    try {
      await this.writers[journal].put(key, Buffer.from(JSON.stringify(entry)))
    } catch {
      this.observe(journal, 'failed')
      throw new JournalRejected(journal)
    }
    this.observe(journal, 'written')
    return key
  }

  validator(journal: JournalName): ValidateFunction {
    return this.validators[journal]
  }
}
