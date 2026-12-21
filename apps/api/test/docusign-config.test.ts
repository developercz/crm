import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { docusignConfig } from '../src/platform/config.js'
import { Metrics } from '../src/platform/metrics.js'

// Prostředí DocuSign v konfiguraci nasazení (ADR-144, zadání C8.4 a C8.9).
describe('konfigurace prostředí DocuSign', () => {
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const enabled = {
    DOCUSIGN_ENABLED: 'true',
    DOCUSIGN_ENVIRONMENT: 'demo',
    DOCUSIGN_BASE_URI: 'https://demo.docusign.net',
    DOCUSIGN_ACCOUNT_ID: 'acc',
    DOCUSIGN_INTEGRATION_KEY: 'ik',
    DOCUSIGN_USER_ID: 'user',
    DOCUSIGN_PRIVATE_KEY: privateKey,
  }
  const hmac = { docusign: ['h'] }

  it('bez konfigurace je konektor vypnutý v prostředí demo', () => {
    expect(docusignConfig({})).toEqual({ enabled: false, environment: 'demo', oauthHost: 'account-d.docusign.com' })
    expect(docusignConfig({ DOCUSIGN_ENVIRONMENT: 'production', DOCUSIGN_ENABLED: 'false' })).toEqual({ enabled: false, environment: 'production', oauthHost: 'account.docusign.com' })
  })

  it('nesoulad prostředí a hostitelů zastaví start', () => {
    expect(() => docusignConfig({ DOCUSIGN_ENVIRONMENT: 'sandbox' })).toThrow(/demo nebo production/)
    expect(() => docusignConfig({ DOCUSIGN_ENVIRONMENT: 'demo', DOCUSIGN_OAUTH_HOST: 'account.docusign.com' })).toThrow(/nepatří prostředí demo/)
    expect(() => docusignConfig({ DOCUSIGN_ENVIRONMENT: 'production', DOCUSIGN_OAUTH_HOST: 'account-d.docusign.com' })).toThrow(/nepatří prostředí production/)
    expect(() => docusignConfig({ DOCUSIGN_ENVIRONMENT: 'demo', DOCUSIGN_BASE_URI: 'https://eu.docusign.net' })).toThrow(/demo musí být/)
    expect(() => docusignConfig({ DOCUSIGN_ENVIRONMENT: 'production', DOCUSIGN_BASE_URI: 'https://demo.docusign.net' })).toThrow(/production musí být/)
    expect(() => docusignConfig({ DOCUSIGN_ENVIRONMENT: 'production', DOCUSIGN_BASE_URI: 'https://eu.example.net' })).toThrow(/production musí být/)
    expect(() => docusignConfig({ DOCUSIGN_BASE_URI: 'https://demo.docusign.net/restapi' })).toThrow(/bez cesty/)
    expect(() => docusignConfig({ DOCUSIGN_ENABLED: 'ano' })).toThrow(/true nebo false/)
  })

  it('zapnutý konektor bez kompletní konfigurace nebo tajemství zastaví start', () => {
    expect(() => docusignConfig({ DOCUSIGN_ENABLED: 'true' }, hmac)).toThrow(/DOCUSIGN_BASE_URI, DOCUSIGN_ACCOUNT_ID, DOCUSIGN_INTEGRATION_KEY, DOCUSIGN_USER_ID, DOCUSIGN_PRIVATE_KEY/)
    expect(() => docusignConfig(enabled)).toThrow(/INBOUND_SECRET_DOCUSIGN/)
    expect(() => docusignConfig({ ...enabled, DOCUSIGN_PRIVATE_KEY: 'x' }, hmac)).toThrow(/není platný soukromý klíč/)
    const message = (() => {
      try {
        docusignConfig({ ...enabled, DOCUSIGN_PRIVATE_KEY: 'tajne' }, hmac)
      } catch (e) {
        return (e as Error).message
      }
    })()
    expect(message).not.toContain('tajne')
  })

  it('kompletní konfigurace zapne konektor', () => {
    expect(docusignConfig(enabled, hmac)).toEqual({ enabled: true, environment: 'demo', oauthHost: 'account-d.docusign.com', baseUri: 'https://demo.docusign.net', accountId: 'acc', integrationKey: 'ik', userId: 'user', privateKey })
    expect(docusignConfig({ ...enabled, DOCUSIGN_ENVIRONMENT: 'production', DOCUSIGN_BASE_URI: 'https://eu.docusign.net/' }, hmac)).toMatchObject({ enabled: true, environment: 'production', oauthHost: 'account.docusign.com', baseUri: 'https://eu.docusign.net' })
  })

  it('metrika ukazuje prostředí nasazení', () => {
    const m = new Metrics()
    expect(m.render()).not.toContain('crm_docusign_info')
    m.docusignEnvironment('demo', false)
    expect(m.render()).toContain('crm_docusign_info{environment="demo",enabled="false"} 1')
  })
})
