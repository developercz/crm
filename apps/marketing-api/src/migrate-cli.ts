import { migrate, readMigrations } from './platform/migrate.js'
import { ENVIRONMENTS, type Environment } from './platform/config.js'
import { MODULE_IDS } from './modules/index.js'

// Migrace jako hook PreSync pod vlastníkem schémat. Aplikační role z APP_DB_ROLE dostane jen práva k datům (ADR-131).
const url = process.env.DATABASE_URL
const env = process.env.MARKETING_DB_ENVIRONMENT as Environment | undefined
const role = process.env.APP_DB_ROLE
if (!url || !env || !role) throw new Error('Chybí DATABASE_URL, MARKETING_DB_ENVIRONMENT nebo APP_DB_ROLE')
if (!ENVIRONMENTS.includes(env)) throw new Error(`MARKETING_DB_ENVIRONMENT musí být ${ENVIRONMENTS.join(', ')}`)
await migrate(url, readMigrations(process.env.MIGRATIONS_DIR ?? 'migrations', MODULE_IDS), env, role, (m) => console.log(JSON.stringify({ level: 'info', msg: m })))
console.log(JSON.stringify({ level: 'info', msg: 'migrace Marketingu dokončeny' }))
