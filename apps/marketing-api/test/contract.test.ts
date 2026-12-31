import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { checkContractRules, contractFromDoc } from '../src/platform/contract.js'
import { checkRegistry, type ModuleDefinition } from '../src/platform/modules.js'
import { createLocalization } from '../src/platform/i18n.js'
import { MODULE_IDS } from '../src/modules/index.js'
import { contract, CONTRACT_PATH, createTestEnv, messages, type TestEnv } from './helpers.js'

const doc = () => parse(readFileSync(CONTRACT_PATH, 'utf8')) as Record<string, any>

// Kontrakt je zdroj tras, validace a oprávnění, vyhodnocení fail-closed (ADR-94, ADR-240).
describe('kontrakt Marketingu', () => {
  it('platný kontrakt projde pravidly a má proces u každé operace', () => {
    expect(checkContractRules(doc())).toEqual([])
    for (const op of contract.operations.values()) expect(['api', 'public', 'inbound']).toContain(op.process)
  })

  it('odmítne neznámé rozšíření, prázdná oprávnění a veřejnou operaci s oprávněním', () => {
    const d = doc()
    d.paths['/v1/forms'].get['x-required-permissions'] = []
    d.paths['/v1/forms'].post['x-required-permission'] = ['mk:forms:write']
    d.paths['/v1/public/confirm'].get['x-required-permissions'] = ['mk:forms:read']
    d.paths['/v1/audit'].get['x-required-permissions'] = ['mk:neznamy:opravneni']
    delete d.paths['/v1/subscribers'].get['x-process']
    d.paths['/v1/public/unsubscribe'].post.security = [{ oidc: [] }]
    const errors = checkContractRules(d)
    expect(errors).toEqual(
      expect.arrayContaining([
        'listForms: prázdná oprávnění mimo x-authenticated-only',
        'createForm: neznámé rozšíření x-required-permission',
        'getConfirmPage: veřejná operace s oprávněními',
        'listAudit: oprávnění mk:neznamy:opravneni není v katalogu',
        'listSubscribers: x-process musí být api, public, inbound',
        'oneClickUnsubscribe: operace procesu public musí mít security prázdné',
      ]),
    )
    expect(() => contractFromDoc(d)).toThrow(/porušuje pravidla/)
  })

  it('politika bez x-default nebo s neplatnou výchozí hodnotou zastaví start', () => {
    const d = doc()
    delete d.components.schemas.PolicySet.properties.form_pow_difficulty['x-default']
    expect(() => contractFromDoc(d)).toThrow(/x-default/)
    const e = doc()
    e.components.schemas.PolicySet.properties.form_pow_difficulty['x-default'] = 99
    expect(() => contractFromDoc(e)).toThrow(/neodpovídají schématu/)
  })

  it('discriminator šablon má mapping shodný s const větví, rozpor zastaví start', () => {
    const d = doc()
    d.components.schemas.TemplateInline.discriminator.mapping.text = '#/components/schemas/TemplateVarNode'
    expect(() => contractFromDoc(d)).toThrow(/mapping text neodpovídá const větve/)
    const e = doc()
    delete e.components.schemas.TemplateBlock.discriminator.mapping
    expect(() => contractFromDoc(e)).toThrow(/discriminator bez mapping/)
    // Ajv vybere větev podle type a chyba je jen u pole té větve.
    const errors = contract.validateBody('createTemplate', 'application/json', { name: 'x', content: { locales: ['cs-CZ'], default_locale: 'cs-CZ', subject: { 'cs-CZ': [{ type: 'text', text: 'a' }] }, preheader: { 'cs-CZ': '' }, theme: { font: 'sans', text_color: '#000000', background: '#ffffff', content_background: '#ffffff', link_color: '#000000' }, blocks: [{ id: 'd1', type: 'divider', color: 'red' }, { id: 'f1', type: 'footer' }] } })
    expect(errors.map((x) => x.field)).toEqual(['content.blocks.0.color'])
  })

  it('validace těla podle kontraktu s klíči textů a nulovatelnost jen přes type', () => {
    const errors = contract.validateBody('createPurpose', 'application/json', { key: 'X', type: 'marketing' })
    expect(errors.map((e) => e.field)).toEqual(expect.arrayContaining(['key', 'legal_basis', 'texts']))
    expect(errors.every((e) => e.message.key.startsWith('api.schema.'))).toBe(true)
    expect(readFileSync(CONTRACT_PATH, 'utf8')).not.toMatch(/nullable:/)
  })
})

describe('registr modulů a trasy', () => {
  let env: TestEnv
  beforeAll(async () => {
    env = await createTestEnv()
  })
  afterAll(() => env.dispose())

  it('registr je platný a pořadí migrací odpovídá pořadí závislostí', () => {
    expect(checkRegistry(env.registry.modules, contract)).toEqual([])
    expect(env.registry.modules.map((m) => m.id)).toEqual(MODULE_IDS)
  })

  it('operace mimo kontrakt, neimplementovaná operace a doménový modul závislý na konektoru zastaví start', async () => {
    const extra: ModuleDefinition = { id: 'extra', category: 'domain', dependsOn: ['crm_connector'], schema: 'extra', operations: { neexistujici: async () => ({ status: 200 }) } }
    const errors = checkRegistry([...env.registry.modules.filter((m) => m.id !== 'forms'), extra], contract)
    expect(errors).toEqual(expect.arrayContaining(['modul extra implementuje operaci neexistujici, která není v kontraktu', 'operaci listForms z kontraktu žádný modul neimplementuje', 'modul extra závisí na konektoru crm_connector']))
    await expect(buildApp({ process: 'api', contract, db: env.db, modules: [...env.registry.modules, extra], localization: createLocalization(messages), authenticate: async () => Promise.reject(new Error('x')) })).rejects.toThrow(/Registr modulů/)
  })

  it('trasa, která není v kontraktu procesu, zastaví start', async () => {
    const app = await env.app('public')
    expect(() => app.get('/v1/necekana', async () => ({}))).toThrow(/není v kontraktu/)
    // Operace přihlášených na veřejném hostu neexistuje.
    expect((await app.inject({ method: 'GET', url: '/v1/forms' })).statusCode).toBe(404)
    const api = await env.app('api')
    expect((await api.inject({ method: 'GET', url: '/v1/public/embed.js' })).statusCode).toBe(404)
  })
})
