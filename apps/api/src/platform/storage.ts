import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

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
  // Malé dokumenty, které zapisuje přímo API, například deník výmazů mimo databázi (ADR-133).
  putText(key: string, body: string, contentType: string): Promise<void>
  getText(key: string): Promise<string | null>
  list(prefix: string): Promise<string[]>
}

export type S3Config = { endpoint?: string; region: string; bucket: string; forcePathStyle: boolean; accessKeyId?: string; secretAccessKey?: string }

const hexToBase64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64')
const base64ToHex = (b64: string) => Buffer.from(b64, 'base64').toString('hex')

export function s3Storage(cfg: S3Config): ObjectStorage {
  const client = new S3Client({
    region: cfg.region,
    forcePathStyle: cfg.forcePathStyle,
    ...(cfg.endpoint ? { endpoint: cfg.endpoint } : {}),
    ...(cfg.accessKeyId && cfg.secretAccessKey ? { credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey } } : {}),
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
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
        if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null
        throw e
      }
    },
    async copy(from, to) {
      await client.send(new CopyObjectCommand({ Bucket: cfg.bucket, CopySource: `${cfg.bucket}/${from.split('/').map(encodeURIComponent).join('/')}`, Key: to, ChecksumAlgorithm: 'SHA256' }))
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: key }))
    },
    async putText(key, body, contentType) {
      await client.send(new PutObjectCommand({ Bucket: cfg.bucket, Key: key, Body: body, ContentType: contentType }))
    },
    async getText(key) {
      try {
        const r = await client.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key }))
        return (await r.Body?.transformToString('utf-8')) ?? null
      } catch (e) {
        if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null
        throw e
      }
    },
    async list(prefix) {
      const keys: string[] = []
      let token: string | undefined
      do {
        const r = await client.send(new ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: prefix, ...(token ? { ContinuationToken: token } : {}) }))
        keys.push(...(r.Contents ?? []).map((c) => c.Key!).filter(Boolean))
        token = r.IsTruncated ? r.NextContinuationToken : undefined
      } while (token)
      return keys
    },
  }
}
