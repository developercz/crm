// Kontrola běhového prostředí image API zevnitř image bez shellu (ADR-168).
// Spouští ji CI: docker run --rm --read-only -v "$PWD/deploy:/checks:ro" crm-api:ci node /checks/check-api-image.mjs
// Ověří uživatele 65532, že image nemá shell, správce balíčků ani npm, a že má certifikáty CA, časová pásma
// a plná data ICU pro češtinu, na kterých závisí odchozí TLS, company_timezone a texty UI.
import fs from 'node:fs'
import tls from 'node:tls'

const errors = []
if (process.getuid() !== 65532 || process.getgid() !== 65532) errors.push(`běží pod ${process.getuid()}:${process.getgid()}, očekáváno 65532:65532`)

const forbidden = [
  '/bin/sh', '/bin/bash', '/bin/dash', '/bin/ash', '/bin/busybox', '/usr/bin/sh', '/usr/bin/bash',
  '/usr/bin/apt', '/usr/bin/apt-get', '/usr/bin/dpkg', '/sbin/apk', '/usr/bin/perl',
  '/usr/local/bin/npm', '/usr/local/bin/npx', '/nodejs/bin/npm', '/nodejs/bin/npx', '/usr/local/lib/node_modules/npm',
]
for (const path of forbidden) {
  if (fs.existsSync(path)) errors.push(`image obsahuje ${path}`)
}

const ca = process.env.SSL_CERT_FILE
if (!ca || !fs.existsSync(ca) || !fs.readFileSync(ca, 'utf8').includes('BEGIN CERTIFICATE')) errors.push('chybí svazek certifikátů CA v SSL_CERT_FILE')
if (tls.rootCertificates.length === 0) errors.push('Node nemá kořenové certifikáty')
if (!fs.existsSync('/usr/share/zoneinfo/Europe/Prague')) errors.push('chybí data časových pásem')
const prague = new Date(Date.UTC(2026, 6, 1, 12)).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague' })
if (prague !== '1. 7. 2026 14:00:00') errors.push(`čas v Europe/Prague vychází ${prague}`)
const month = new Intl.DateTimeFormat('cs-CZ', { month: 'long' }).format(new Date(2026, 11, 1))
if (month !== 'prosinec') errors.push(`ICU bez češtiny, prosinec vychází ${month}`)
if (['d', 'č', 'c'].sort(new Intl.Collator('cs').compare).join('') !== 'cčd') errors.push('řazení podle češtiny nefunguje')

for (const e of errors) console.error(`check-api-image: ${e}`)
if (errors.length) process.exit(1)
console.log(`check-api-image: Node ${process.version}, ICU ${process.versions.icu}, OpenSSL ${process.versions.openssl}, bez shellu a správce balíčků`)
