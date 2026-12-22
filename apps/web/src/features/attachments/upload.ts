import { ApiError, type Api } from '../../api/client'
import type { Attachment, AttachmentInit, AttachmentUpload } from '../../api/types'

// Největší příloha podle AttachmentInit.size_bytes (100 MB).
export const MAX_BYTES = 104_857_600

// Chyba při PUT do úložiště. Úložiště nevrací problém podle kontraktu, proto se hlášení skládá z klíče textu
// podle stavu (ADR-110). Stav 0 je síťová chyba, například nedostupné úložiště nebo CORS (ADR-106, ADR-116).
export class StorageUploadError extends Error {
  constructor(readonly status: number) {
    super(`Úložiště odmítlo nahrání (${status})`)
  }
}

export async function sha256Hex(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// Nahrání verze přílohy ve třech krocích (ADR-51, ADR-106): začátek s velikostí a SHA-256, PUT souboru do úložiště
// předpodepsanou URL s hlavičkami z API a potvrzení, při kterém server obsah ověří. Každý krok má vlastní Idempotency-Key.
export async function uploadAttachment(api: Api, file: File, target: Pick<AttachmentInit, 'parent_type' | 'parent_id' | 'document_id'>): Promise<Attachment> {
  const init: AttachmentInit = {
    ...target,
    filename: file.name,
    mime: file.type || 'application/octet-stream',
    size_bytes: file.size,
    sha256: await sha256Hex(file),
  }
  const started = await api.versioned<AttachmentUpload>('POST', '/v1/attachments', { body: init, idempotencyKey: crypto.randomUUID() })
  try {
    await api.upload(started.body.upload_url!, started.body.upload_headers ?? {}, file)
  } catch (e) {
    throw new StorageUploadError(e instanceof ApiError ? e.status : 0)
  }
  const done = await api.versioned<Attachment>('POST', `/v1/attachments/${started.body.id}/complete`, { idempotencyKey: crypto.randomUUID(), ifMatch: started.etag ?? 1 })
  return done.body
}
