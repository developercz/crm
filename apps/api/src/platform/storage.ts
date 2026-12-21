import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { createHash } from 'node:crypto'
import { ERASURE_JOURNAL_PREFIX, type ErasureJournalReader, type ErasureJournalWriter, type LegacyErasureJournal } from './erasure.js'

export type StoredObject = { size: number; sha256: string | null }

// Úložiště souborů kompatibilní s S3 (ADR-106). Soubory jdou přímo mezi klientem a úložištěm přes předpodepsané URL.
export type ObjectStorage = {
  // URL pro nahrání. Úložiště odmítne soubor s jiným SHA-256 nebo velikostí.
  presignPut(key: string, opts: { sha256Hex: string; size: number; contentType: string; expiresSeconds: number }): Promise<{ url: string; headers: Record<string, string> }>
  presignGet(key: string, opts: { filename: string; expiresSeconds: number }): Promise<string>
  head(key: string): Promise<StoredObject | null>
  // Kopie objektu v úložišti. Úložiště SHA-256 kopie spočítá znovu, takže ho jde porovnat s deklarovaným (ADR-129).
  copy(from: string, to: string): Promise<void>
  delete(key: string): Promise<void>
  // Čtení malých dokumentů. Slouží jen starému deníku výmazů v bucketu příloh z doby před ADR-148 (legacyErasureJournal).
  getText(key: string): Promise<string | null>
  list(prefix: string): Promise<string[]>
}

export type S3Config = { endpoint?: string; region: string; bucket: string; forcePathStyle: boolean; accessKeyId?: string; secretAccessKey?: string }

const hexToBase64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64')
const base64ToHex = (b64: string) => Buffer.from(b64, 'base64').toString('hex')

const statusOf = (e: unknown) => (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode

function s3Client(cfg: S3Config) {
  return new S3Client({
    region: cfg.region,
    forcePathStyle: cfg.forcePathStyle,
    ...(cfg.endpoint ? { endpoint: cfg.endpoint } : {}),
    ...(cfg.accessKeyId && cfg.secretAccessKey ? { credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey } } : {}),
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
}

async function getText(client: S3Client, bucket: string, key: string): Promise<string | null> {
  try {
    const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
    return (await r.Body?.transformToString('utf-8')) ?? null
  } catch (e) {
    if (statusOf(e) === 404) return null
    throw e
  }
}

async function listKeys(client: S3Client, bucket: string, prefix: string): Promise<string[]> {
  const keys: string[] = []
  let token: string | undefined
  do {
    const r = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ...(token ? { ContinuationToken: token } : {}) }))
    keys.push(...(r.Contents ?? []).map((c) => c.Key!).filter(Boolean))
    token = r.IsTruncated ? r.NextContinuationToken : undefined
  } while (token)
  return keys
}

export function s3Storage(cfg: S3Config): ObjectStorage {
  const client = s3Client(cfg)
  return {
    async presignPut(key, opts) {
      const checksum = hexToBase64(opts.sha256Hex)
      const cmd = new PutObjectCommand({ Bucket: cfg.bucket, Key: key, ContentType: opts.contentType, ContentLength: opts.size, ChecksumSHA256: checksum })
      const url = await getSignedUrl(client, cmd, { expiresIn: opts.expiresSeconds, signableHeaders: new Set(['content-type', 'content-length', 'x-amz-checksum-sha256']) })
      return { url, headers: { 'content-type': opts.contentType, 'x-amz-checksum-sha256': checksum } }
    },
    async presignGet(key, opts) {
      const disposition = `attachment; filename*=UTF-8''${encodeURIComponent(opts.filename)}`
      return getSignedUrl(client, new GetObjectCommand({ Bucket: cfg.bucket, Key: key, ResponseContentDisposition: disposition }), { expiresIn: opts.expiresSeconds })
    },
    async head(key) {
      try {
        const r = await client.send(new HeadObjectCommand({ Bucket: cfg.bucket, Key: key, ChecksumMode: 'ENABLED' }))
        return { size: Number(r.ContentLength ?? 0), sha256: r.ChecksumSHA256 ? base64ToHex(r.ChecksumSHA256.split('-')[0]!) : null }
      } catch (e) {
        if (statusOf(e) === 404) return null
        throw e
      }
    },
    async copy(from, to) {
      await client.send(new CopyObjectCommand({ Bucket: cfg.bucket, CopySource: `${cfg.bucket}/${from.split('/').map(encodeURIComponent).join('/')}`, Key: to, ChecksumAlgorithm: 'SHA256' }))
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: key }))
    },
    getText: (key) => getText(client, cfg.bucket, key),
    list: (prefix) => listKeys(client, cfg.bucket, prefix),
  }
}

// Bucket deníku výmazů (ADR-148). Vlastní bucket a klíče, oddělené od bucketu příloh.
export type ErasureJournalStorageConfig = S3Config & { accessKeyId: string; secretAccessKey: string }

// Zapisovač deníku pro API. Jen HeadObject a PutObject s kontrolním součtem SHA-256, který úložiště ověří (ADR-129).
// Bucket s Object Lock kontrolní součet u zápisu vyžaduje, verze bez něj by neprošla.
export function s3ErasureJournalWriter(cfg: ErasureJournalStorageConfig): ErasureJournalWriter {
  const client = s3Client(cfg)
  return {
    async head(key) {
      try {
        const r = await client.send(new HeadObjectCommand({ Bucket: cfg.bucket, Key: key, ChecksumMode: 'ENABLED' }))
        return { sha256: r.ChecksumSHA256 ? base64ToHex(r.ChecksumSHA256.split('-')[0]!) : null }
      } catch (e) {
        if (statusOf(e) === 404) return null
        throw e
      }
    },
    async put(key, body) {
      const checksum = createHash('sha256').update(body, 'utf8').digest('base64')
      await client.send(new PutObjectCommand({ Bucket: cfg.bucket, Key: key, Body: body, ContentType: 'application/json', ChecksumSHA256: checksum }))
    },
  }
}

// Čtenář deníku pro reapply-erasures a kontrolu deníku. Jen ListObjectsV2 a GetObject.
export function s3ErasureJournalReader(cfg: ErasureJournalStorageConfig): ErasureJournalReader {
  const client = s3Client(cfg)
  return { list: (prefix) => listKeys(client, cfg.bucket, prefix), get: (key) => getText(client, cfg.bucket, key) }
}

// Starý deník pod prefixem erasure-journal/ v bucketu příloh (před ADR-148). Mimo prefix nic nečte ani nemaže.
export function legacyErasureJournal(storage: Pick<ObjectStorage, 'list' | 'getText' | 'delete'>): LegacyErasureJournal {
  const inside = (key: string) => {
    if (!key.startsWith(ERASURE_JOURNAL_PREFIX)) throw new Error(`Klíč ${key} není ve starém deníku výmazů`)
    return key
  }
  return {
    list: async (prefix) => (await storage.list(inside(prefix))).filter((k) => k.startsWith(ERASURE_JOURNAL_PREFIX)),
    get: async (key) => storage.getText(inside(key)),
    delete: async (key) => storage.delete(inside(key)),
  }
}
