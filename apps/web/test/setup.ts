import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'

// Nastavení prohlížeče, například zapamatovaná karta nebo vypnuté zkratky, nesmí přecházet mezi testy.
afterEach(() => {
  cleanup()
  window.localStorage.clear()
  window.sessionStorage.clear()
})
