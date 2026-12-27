import type { ConfigDiffItem } from '../../api/types'

// Pravidla obrazovky Konfigurace (ADR-211). Klíč konfliktu pro overwrite má tvar druh/klíč jako v API.
export const conflictRef = (i: Pick<ConfigDiffItem, 'kind' | 'key'>) => `${i.kind}/${i.key}`

// Přepsat jde jen konflikt změny v cíli. Nekompatibilní a neplatnou položku import nikdy nezapíše.
export const isOverwritable = (i: ConfigDiffItem) => i.action === 'conflict' && i.resolvable

export function overwriteAll(items: ConfigDiffItem[], select: boolean): Set<string> {
  return new Set(select ? items.filter(isOverwritable).map(conflictRef) : [])
}

// Konflikty první, pak změny, beze změny na konci. S onlyChanges se položky beze změny skryjí.
const ORDER: Record<ConfigDiffItem['action'], number> = { conflict: 0, add: 1, change: 2, archive: 3, unchanged: 4 }
export function visibleItems(items: ConfigDiffItem[], onlyChanges: boolean): ConfigDiffItem[] {
  return items.filter((i) => !onlyChanges || i.action !== 'unchanged').sort((a, b) => ORDER[a.action] - ORDER[b.action])
}

// Obsah souboru před nahráním: platný JSON s formátem balíčku. Úplnou kontrolu schématem dělá API.
export function packageError(text: string): { value: unknown } | { error: string } {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { error: 'config.file_not_json' }
  }
  if (!value || typeof value !== 'object' || (value as { format?: unknown }).format !== 'crm-config-package') return { error: 'config.file_not_package' }
  return { value }
}
