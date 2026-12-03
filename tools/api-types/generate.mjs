#!/usr/bin/env node
// Vygeneruje typy z kontraktu: crm-api-types <kontrakt.yaml> <výstup.d.ts>
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import openapiTS, { astToString } from 'openapi-typescript'

const [input, output] = process.argv.slice(2)
if (!input || !output) {
  console.error('Použití: crm-api-types <kontrakt.yaml> <výstup.d.ts>')
  process.exit(2)
}
const ast = await openapiTS(pathToFileURL(resolve(input)))
writeFileSync(resolve(output), `// Vygenerováno z ${input}. Neupravovat ručně.\n${astToString(ast)}`)
