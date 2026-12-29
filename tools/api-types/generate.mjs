#!/usr/bin/env node
// Vygeneruje z kontraktu typy a katalog: crm-api-types <kontrakt.yaml> <výstup.d.ts> [katalog.json]
// Katalog nese politiky s typem, povolenými hodnotami, mezemi, výchozí hodnotou a způsobem vyhodnocení (ADR-62, ADR-74)
// a oprávnění s výchozími rolemi a příznakem citlivosti (ADR-56, ADR-78), aby je UI neopisovalo z kontraktu ručně,
// a katalog reportů z x-report-catalog pro ukázku (ADR-183).
// Texty politik a oprávnění jsou v katalogu textů UI, ne v kontraktu (ADR-96).
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import openapiTS, { astToString } from 'openapi-typescript'
import { parse } from 'yaml'

const [input, output, catalogPath] = process.argv.slice(2)
if (!input || !output) {
  console.error('Použití: crm-api-types <kontrakt.yaml> <výstup.d.ts> [katalog.json]')
  process.exit(2)
}
const ast = await openapiTS(pathToFileURL(resolve(input)))
writeFileSync(resolve(output), `// Vygenerováno z ${input}. Neupravovat ručně.\n${astToString(ast)}`)

if (catalogPath) {
  const doc = parse(readFileSync(resolve(input), 'utf8'))
  const props = doc.components?.schemas?.PolicySet?.properties
  if (!props) throw new Error('Kontrakt nemá schéma PolicySet')
  const policies = Object.entries(props).map(([key, p]) => {
    if (!('x-default' in p) || !p['x-policy-evaluation']) throw new Error(`Politika ${key} nemá x-default nebo x-policy-evaluation`)
    return {
      key,
      type: p.type,
      ...(p.enum ? { enum: p.enum } : {}),
      ...(p.minimum !== undefined ? { minimum: p.minimum } : {}),
      ...(p.maximum !== undefined ? { maximum: p.maximum } : {}),
      default: p['x-default'],
      evaluation: p['x-policy-evaluation'],
    }
  })
  const perms = doc['x-permission-catalog']?.permissions
  if (!perms) throw new Error('Kontrakt nemá x-permission-catalog')
  // clientOnly: oprávnění jen pro integrační klienty, roli ho přiřadit nejde (ADR-252).
  const permissions = Object.entries(perms).map(([name, p]) => ({ name, roles: p.roles ?? [], sensitive: p.sensitive === true, clientOnly: p['x-client-only'] === true }))
  // Sémantická vrstva reportů (ADR-183) pro ukázku a testy webu. Obrazovky berou katalog z GET /v1/reports/catalog,
  // který je zúžený podle oprávnění uživatele, tento výpis slouží jen ukázce bez backendu.
  const reports = doc['x-report-catalog']
  if (!reports?.entities || !reports?.types) throw new Error('Kontrakt nemá x-report-catalog')
  // Standardní pole záznamů pro pravidla a rozložení (ADR-200, ADR-202) jen pro ukázku a falešné API. Obrazovky berou pole
  // z GET /v1/record-fields/{entity}.
  const recordFields = doc['x-record-fields']?.entities
  if (!recordFields) throw new Error('Kontrakt nemá x-record-fields')
  writeFileSync(resolve(catalogPath), JSON.stringify({ policies, permissions, reports: { types: reports.types, entities: reports.entities }, recordFields }, null, 2) + '\n')
}
