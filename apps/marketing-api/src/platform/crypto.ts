import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { TenantSecrets } from './config.js'

// Podepsané odkazy, klíče formulářů a klíčované otisky adres podle klíčů tenanta ze správce klíčů (ADR-30, ADR-241).
// Tenant je v tokenu čitelný, aby šlo vybrat jeho klíč. Platnost potvrzuje jen podpis.

const b64u = (b: Buffer) => b.toString('base64url')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TRACKING_VERSION = 1
const uuidBytes = (id: string) => Buffer.from(id.replaceAll('-', ''), 'hex')
const uuidOf = (b: Buffer) => b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')

export type TokenKind = 'doi' | 'pref' | 'unsub' | 'form'
export type TokenPayload = { k: TokenKind; [key: string]: string | number }

export class TenantKeys {
  constructor(private readonly secrets: Map<string, TenantSecrets>) {}

  has(tenantId: string): boolean {
    return this.secrets.has(tenantId)
  }

  private of(tenantId: string): TenantSecrets {
    const s = this.secrets.get(tenantId)
    if (!s) throw new Error('Tenant nemá klíče v MARKETING_TENANT_SECRETS')
    return s
  }

  // Token odkazu v1.<tenant>.<data>.<podpis>. Druh tokenu je uvnitř podepsaných dat, takže token jednoho druhu nejde použít jinde.
  sign(tenantId: string, payload: TokenPayload): string {
    const body = `v1.${tenantId}.${b64u(Buffer.from(JSON.stringify(payload)))}`
    return `${body}.${b64u(createHmac('sha256', this.of(tenantId).linkKeys[0]!).update(body).digest())}`
  }

  verify(token: string, kind: TokenKind): { tenantId: string; payload: TokenPayload } | null {
    const parts = token.split('.')
    if (parts.length !== 4 || parts[0] !== 'v1') return null
    const [, tenantId, data, sig] = parts as [string, string, string, string]
    if (!UUID.test(tenantId) || !this.secrets.has(tenantId)) return null
    const body = `v1.${tenantId}.${data}`
    const given = Buffer.from(sig, 'base64url')
    const ok = this.of(tenantId).linkKeys.some((k) => {
      const expected = createHmac('sha256', k).update(body).digest()
      return given.length === expected.length && timingSafeEqual(given, expected)
    })
    if (!ok) return null
    try {
      const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as TokenPayload
      return payload && payload.k === kind ? { tenantId, payload } : null
    } catch {
      return null
    }
  }

  // Statický klíč formuláře pro vložení na cizí web: tenant a formulář v bajtech a zkrácený podpis.
  formKey(tenantId: string, formId: string): string {
    const ids = Buffer.concat([Buffer.from(tenantId.replaceAll('-', ''), 'hex'), Buffer.from(formId.replaceAll('-', ''), 'hex')])
    return `${b64u(ids)}.${b64u(this.formMac(this.of(tenantId).linkKeys[0]!, ids))}`
  }

  parseFormKey(key: string): { tenantId: string; formId: string } | null {
    const [idsPart, macPart] = key.split('.')
    if (!idsPart || !macPart) return null
    const ids = Buffer.from(idsPart, 'base64url')
    if (ids.length !== 32) return null
    const toUuid = (b: Buffer) => b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
    const tenantId = toUuid(ids.subarray(0, 16))
    if (!this.secrets.has(tenantId)) return null
    const given = Buffer.from(macPart, 'base64url')
    const ok = this.of(tenantId).linkKeys.some((k) => {
      const expected = this.formMac(k, ids)
      return given.length === expected.length && timingSafeEqual(given, expected)
    })
    return ok ? { tenantId, formId: toUuid(ids.subarray(16)) } : null
  }

  private formMac(key: Buffer, ids: Buffer): Buffer {
    return createHmac('sha256', key).update('form-key:').update(ids).digest().subarray(0, 16)
  }

  // Token měření v adrese pixelu a přesměrování (ADR-293): t<data>.<podpis>, data jsou bajty verze, druhu, tenanta, id zprávy
  // a u kliku pořadí odkazu. Žádný osobní údaj ani cíl odkazu, jen pseudonymní id zprávy a odkazu. Podpis HMAC-SHA256
  // klíčem odkazů tenanta zkrácený na 128 bitů s oddělením domény, ověří ho každý klíč v rotaci.
  trackingToken(tenantId: string, kind: 'open' | 'click', messageId: string, linkIndex?: number): string {
    if (!UUID.test(tenantId) || !UUID.test(messageId)) throw new Error('Token měření potřebuje id tenanta a zprávy')
    const click = kind === 'click'
    if (click && (!Number.isInteger(linkIndex) || linkIndex! < 1 || linkIndex! > 65535)) throw new Error('Token kliku potřebuje pořadí odkazu')
    const data = Buffer.alloc(click ? 36 : 34)
    data[0] = TRACKING_VERSION
    data[1] = click ? 2 : 1
    uuidBytes(tenantId).copy(data, 2)
    uuidBytes(messageId).copy(data, 18)
    if (click) data.writeUInt16BE(linkIndex!, 34)
    return `${b64u(data)}.${b64u(this.trackingMac(this.of(tenantId).linkKeys[0]!, data))}`
  }

  parseTrackingToken(token: string): { tenantId: string; kind: 'open' | 'click'; messageId: string; linkIndex: number | null } | null {
    if (token.length > 120) return null
    const m = /^([A-Za-z0-9_-]{46,48})\.([A-Za-z0-9_-]{22})$/.exec(token)
    if (!m) return null
    const data = Buffer.from(m[1]!, 'base64url')
    if (data[0] !== TRACKING_VERSION || !((data[1] === 1 && data.length === 34) || (data[1] === 2 && data.length === 36))) return null
    const tenantId = uuidOf(data.subarray(2, 18))
    if (!this.secrets.has(tenantId)) return null
    const given = Buffer.from(m[2]!, 'base64url')
    const ok = this.of(tenantId).linkKeys.some((k) => {
      const expected = this.trackingMac(k, data)
      return given.length === expected.length && timingSafeEqual(given, expected)
    })
    if (!ok) return null
    const click = data[1] === 2
    const linkIndex = click ? data.readUInt16BE(34) : null
    if (click && linkIndex! < 1) return null
    return { tenantId, kind: click ? 'click' : 'open', messageId: uuidOf(data.subarray(18, 34)), linkIndex }
  }

  private trackingMac(key: Buffer, data: Buffer): Buffer {
    return createHmac('sha256', key).update('tracking-token:').update(data).digest().subarray(0, 16)
  }

  // Klíč bucketu kvóty z IP adresy: HMAC klíčem tenanta se dnem, stejný ve všech podech. IP se neukládá a klíč bucketu
  // v Valkey vyprší za pár minut (ADR-231 bod 3).
  ipKey(tenantId: string, ip: string, now = new Date()): string {
    return createHmac('sha256', this.of(tenantId).linkKeys[0]!).update(`ip:${now.toISOString().slice(0, 10)}:${ip}`).digest('base64url').slice(0, 22)
  }

  // Klíčovaný otisk normalizované adresy. Bez klíče tenanta nejde otisk spočítat ani ze seznamu adres (ADR-225 bod 3).
  emailHash(tenantId: string, normalizedEmail: string): Buffer {
    return createHmac('sha256', this.of(tenantId).emailHashKey).update(normalizedEmail).digest()
  }
}

// Adresa pro shodu a otisk: bez mezer kolem a malými písmeny. Neplatná adresa vrací null.
const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

export function normalizeEmail(raw: string): string | null {
  const v = raw.trim().toLowerCase()
  if (v.length > 254 || !EMAIL.test(v)) return null
  return v
}

// Řešení výpočetní výzvy: SHA-256 nad token:nonce má aspoň difficulty nulových bitů na začátku (ADR-231 bod 3).
export function powValid(token: string, nonce: string, difficulty: number): boolean {
  if (!/^[0-9]{1,20}$/.test(nonce)) return false
  const h = createHash('sha256').update(`${token}:${nonce}`).digest()
  let bits = 0
  for (const byte of h) {
    if (byte === 0) {
      bits += 8
      continue
    }
    bits += Math.clz32(byte) - 24
    break
  }
  return bits >= difficulty
}
