import { useState } from 'react'
import type { Key } from 'react-aria-components'

// Poslední otevřená karta stránky záznamu pro daný typ záznamu (UX 6). Je to nastavení prohlížeče, ne data CRM.
// Uložená karta, která uživateli není dostupná, například bez oprávnění, se nahradí první dostupnou.
export function useRememberedTab(recordType: string, available: (string | false)[]) {
  const keys = available.filter((k): k is string => !!k)
  const storageKey = `crm.tab.${recordType}`
  const [stored, setStored] = useState(() => window.localStorage.getItem(storageKey))
  const selectedKey = stored && keys.includes(stored) ? stored : keys[0]!
  return {
    selectedKey,
    onSelectionChange: (key: Key) => {
      const k = String(key)
      window.localStorage.setItem(storageKey, k)
      setStored(k)
    },
  }
}
