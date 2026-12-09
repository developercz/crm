import { resolve } from 'node:path'
import { grantRuntime, migrate, readMigrations } from './platform/migrate.js'
import { migrationOrder } from './platform/modules.js'
import { modules } from './modules/index.js'

// Spouští se jako hook PreSync před nasazením nové verze (ADR-60).
const url = process.env.DATABASE_URL
if (!url) throw new Error('Chybí proměnná prostředí DATABASE_URL')
const dir = resolve(process.env.MIGRATIONS_DIR ?? 'migrations')
await migrate(url, readMigrations(dir, migrationOrder(modules)), (m) => console.log(m))
// Migrace běží pod vlastníkem schémat a API pod vlastní rolí jen s právy k datům (ADR-131).
const role = process.env.APP_DB_ROLE
if (role) await grantRuntime(url, role, (m) => console.log(m))
else console.log('APP_DB_ROLE chybí, práva role API se nenastavují')
