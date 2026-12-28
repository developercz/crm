import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

// Šifrování tajemství uložených v databázi klíčem ze správce klíčů (ADR-30, ADR-218). AES-256-GCM s náhodným IV,
// id klíče je v doplňujících datech, takže šifrový text nejde podstrčit pod jiné id. Klíče přicházejí z proměnné
// WEBHOOK_SECRET_KEYS (ExternalSecret crm/webhooks) ve tvaru id:base64,id:base64. První klíč šifruje, ostatní jen dešifrují,
// takže rotace klíče je přidání nového na začátek a úloha webhooks.reencrypt přešifruje uložená tajemství.

export type Sealed = { keyId: string; ciphertext: string }

export class SecretBox {
  private readonly keys: Map<string, Buffer>
  readonly activeKeyId: string

  constructor(keys: { id: string; key: Buffer }[]) {
    if (!keys.length) throw new Error('SecretBox potřebuje aspoň jeden klíč')
    for (const k of keys) {
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(k.id)) throw new Error('Neplatné id klíče tajemství')
      if (k.key.length !== 32) throw new Error(`Klíč ${k.id} musí mít 32 bajtů`)
    }
    this.keys = new Map(keys.map((k) => [k.id, k.key]))
    if (this.keys.size !== keys.length) throw new Error('Id klíčů tajemství se opakují')
    this.activeKeyId = keys[0]!.id
  }

  // Klíče z proměnné prostředí id:base64 oddělené čárkou.
  static fromEnv(value: string | undefined): SecretBox | null {
    if (!value?.trim()) return null
    return new SecretBox(
      value.split(',').map((part) => {
        const i = part.indexOf(':')
        if (i < 1) throw new Error('WEBHOOK_SECRET_KEYS musí mít tvar id:base64')
        return { id: part.slice(0, i).trim(), key: Buffer.from(part.slice(i + 1).trim(), 'base64') }
      }),
    )
  }

  has(keyId: string): boolean {
    return this.keys.has(keyId)
  }

  seal(plaintext: string): Sealed {
    const key = this.keys.get(this.activeKeyId)!
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(this.activeKeyId))
    const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    return { keyId: this.activeKeyId, ciphertext: Buffer.concat([iv, data, cipher.getAuthTag()]).toString('base64') }
  }

  open(sealed: Sealed): string {
    const key = this.keys.get(sealed.keyId)
    if (!key) throw new Error(`Klíč tajemství ${sealed.keyId} není k dispozici`)
    const raw = Buffer.from(sealed.ciphertext, 'base64')
    if (raw.length < 29) throw new Error('Šifrový text tajemství je poškozený')
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
    decipher.setAAD(Buffer.from(sealed.keyId))
    decipher.setAuthTag(raw.subarray(raw.length - 16))
    return Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('utf8')
  }
}
