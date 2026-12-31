import { createHash, createSign, type KeyObject } from 'node:crypto'

// Surová zpráva RFC 5322 s MIME a vlastní podpis DKIM (ADR-274). Používá ji adaptér SES v režimu vlastního podpisu,
// kdyby zkušební odeslání ukázalo, že Easy DKIM nepodepisuje List-Unsubscribe a List-Unsubscribe-Post (ADR-272 bod 3).
// Message-ID a Date zpráva nenese a podpis je nepokrývá, protože je SES při odeslání doplní nebo přepíše.

const CRLF = '\r\n'
const CTL = /[\u0000-\u001f\u007f]/

export class MimeError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

// Hodnota hlavičky nesmí nést konec řádku ani jiný řídicí znak, jinak by šlo podvrhnout další hlavičku.
export function safeHeaderValue(value: string): string {
  if (CTL.test(value)) throw new MimeError('header_injection')
  return value
}

const ASCII_PRINTABLE = /^[\x20-\x7e]*$/

// Slovo podle RFC 2047 pro text mimo ASCII. Každé zakódované slovo má nejvýš 75 znaků, slova se skládají přes CRLF a mezeru.
export function encodeWords(text: string): string {
  safeHeaderValue(text)
  if (ASCII_PRINTABLE.test(text) && !text.includes('=?')) return text
  const words: string[] = []
  let chunk = ''
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk)
      chunk = ''
    }
    chunk += ch
  }
  if (chunk) words.push(chunk)
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join(`${CRLF} `)
}

export type Address = { name: string | null; address: string }

const ADDR = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/

// Adresa ve tvaru "Jméno <adresa>" nebo jen adresa. Neplatný tvar je chyba, nic se nehádá.
export function parseAddress(raw: string): Address {
  safeHeaderValue(raw)
  const m = /^\s*(?:"?([^"<]*?)"?\s*)?<([^<>]+)>\s*$/.exec(raw)
  const address = (m ? m[2]! : raw).trim()
  if (!ADDR.test(address)) throw new MimeError('invalid_address')
  const name = m?.[1]?.trim() || null
  return { name, address }
}

export function formatAddress(a: Address): string {
  if (!a.name) return a.address
  if (ASCII_PRINTABLE.test(a.name) && !/[()<>[\]:;@\\,."]/.test(a.name)) return `${a.name} <${a.address}>`
  if (ASCII_PRINTABLE.test(a.name) && !a.name.includes('=?')) return `"${a.name.replace(/[\\"]/g, '\\$&')}" <${a.address}>`
  return `${encodeWords(a.name)} <${a.address}>`
}

const base64Lines = (s: string) => (Buffer.from(s, 'utf8').toString('base64').match(/.{1,76}/g) ?? []).join(CRLF)

export type RawMessageInput = { from: string; to: string; replyTo?: string; subject: string; text: string; html: string; headers: Record<string, string>; boundary: string }

// Hlavičky v pořadí, jak jdou do zprávy, a tělo multipart/alternative s textovou a HTML verzí v base64.
export function buildMessage(input: RawMessageInput): { headers: [string, string][]; body: string } {
  if (!/^[A-Za-z0-9'()+_,./:=?-]{1,70}$/.test(input.boundary)) throw new MimeError('invalid_boundary')
  const headers: [string, string][] = [
    ['From', formatAddress(parseAddress(input.from))],
    ['To', formatAddress(parseAddress(input.to))],
  ]
  if (input.replyTo) headers.push(['Reply-To', formatAddress(parseAddress(input.replyTo))])
  headers.push(['Subject', encodeWords(input.subject)], ['MIME-Version', '1.0'])
  for (const [k, v] of Object.entries(input.headers)) {
    if (!/^List-Unsubscribe(-Post)?$/.test(k)) throw new MimeError('header_not_allowed')
    headers.push([k, safeHeaderValue(v)])
  }
  headers.push(['Content-Type', `multipart/alternative; boundary="${input.boundary}"`])
  const body = [
    `--${input.boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(input.text),
    `--${input.boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(input.html),
    `--${input.boundary}--`,
    '',
  ].join(CRLF)
  return { headers, body }
}

// Kanonizace relaxed podle RFC 6376 3.4.2 a 3.4.4.
export const relaxedHeader = (name: string, value: string) => `${name.toLowerCase()}:${value.replace(/\r\n(?=[ \t])/g, '').replace(/[ \t]+/g, ' ').trim()}`

export function relaxedBody(body: string): string {
  const lines = body.split(CRLF).map((l) => l.replace(/[ \t]+/g, ' ').replace(/ $/, ''))
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines.length ? `${lines.join(CRLF)}${CRLF}` : ''
}

export type DkimKey = { domain: string; selector: string; privateKey: KeyObject }

// Hlavičky, které podpis pokrývá, pokud ve zprávě jsou. List-Unsubscribe a List-Unsubscribe-Post jsou povinně v h=,
// když zpráva nese odhlášení jedním kliknutím (RFC 8058 bod 4).
export const DKIM_SIGNED = ['from', 'to', 'reply-to', 'subject', 'mime-version', 'content-type', 'list-unsubscribe', 'list-unsubscribe-post']

// Podpis DKIM rsa-sha256 s kanonizací relaxed/relaxed. Vrací hodnotu hlavičky DKIM-Signature.
export function dkimSign(message: { headers: [string, string][]; body: string }, key: DkimKey, now: Date): string {
  if (key.privateKey.asymmetricKeyType !== 'rsa' || (key.privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new MimeError('dkim_key_too_weak')
  if (!/^[a-z0-9.-]+$/i.test(key.domain) || !/^[a-z0-9_-]+$/i.test(key.selector)) throw new MimeError('dkim_invalid_identity')
  const present = message.headers.filter(([n]) => DKIM_SIGNED.includes(n.toLowerCase()))
  const h = present.map(([n]) => n.toLowerCase())
  const bh = createHash('sha256').update(relaxedBody(message.body)).digest('base64')
  const tags = `v=1; a=rsa-sha256; c=relaxed/relaxed; d=${key.domain}; s=${key.selector}; t=${Math.floor(now.getTime() / 1000)}; h=${h.join(':')}; bh=${bh}; b=`
  const data = [...present.map(([n, v]) => relaxedHeader(n, v)), relaxedHeader('DKIM-Signature', tags)].join(CRLF)
  const b = createSign('RSA-SHA256').update(data).sign(key.privateKey, 'base64')
  return `${tags.replace(/; /g, `;${CRLF}\t`)}${b}`
}

export function serialize(message: { headers: [string, string][]; body: string }): string {
  return `${message.headers.map(([n, v]) => `${n}: ${v}`).join(CRLF)}${CRLF}${CRLF}${message.body}`
}
