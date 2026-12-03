import { describe, expect, it } from 'vitest'
import { checkTranslation } from '../src/features/settings/icu'

describe('kontrola překladu ICU (ADR-96)', () => {
  it('stejné proměnné včetně vnořených v množném čísle projdou', () => {
    expect(checkTranslation('{count, plural, one {# firma} other {# firem}} pro {name}', '{count, plural, one {# company} other {# companies}} for {name}', 'en')).toBeNull()
  })
  it('chybějící a navíc přidané proměnné', () => {
    expect(checkTranslation('Vlastník {name}', 'Owner {user}', 'en')).toEqual({ kind: 'variables', missing: ['name'], extra: ['user'] })
  })
  it('neplatná syntaxe', () => {
    expect(checkTranslation('Ahoj {name}', 'Hello {name', 'en')).toEqual({ kind: 'syntax' })
  })
})
