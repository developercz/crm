import { createHash, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { s3Storage } from '../src/platform/storage.js'

const ENDPOINT = process.env.TEST_S3_ENDPOINT

describe.skipIf(!ENDPOINT)('úložiště S3 (ADR-106)', () => {
  const storage = s3Storage({ endpoint: ENDPOINT, region: 'eu-central-1', bucket: 'crm', forcePathStyle: true, accessKeyId: 'test', secretAccessKey: 'test' })
  const body = Buffer.from('Smlouva o dílo, verze 1')
  const sha = createHash('sha256').update(body).digest('hex')

  it('nahrání se správným SHA-256 projde, jiný obsah úložiště odmítne', async () => {
    const key = `attachments/${randomUUID()}`
    const put = await storage.presignPut(key, { sha256Hex: sha, size: body.length, contentType: 'application/pdf', expiresSeconds: 60 })
    const bad = await fetch(put.url, { method: 'PUT', headers: put.headers, body: Buffer.from('Podvržený obsah, verze 1') })
    expect(bad.ok).toBe(false)
    expect(await storage.head(key)).toBeNull()
    const ok = await fetch(put.url, { method: 'PUT', headers: put.headers, body })
    expect(ok.status).toBe(200)
    expect(await storage.head(key)).toEqual({ size: body.length, sha256: sha })
    const get = await fetch(await storage.presignGet(key, { filename: 'smlouva č. 1.pdf', expiresSeconds: 60 }))
    expect(Buffer.from(await get.arrayBuffer()).equals(body)).toBe(true)
    await storage.delete(key)
    expect(await storage.head(key)).toBeNull()
  })
})
