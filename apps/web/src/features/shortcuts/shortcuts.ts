// Klávesové zkratky (UX 11). Prvky obrazovek se označí atributem data-shortcut, zkratka pak najde ten viditelný:
// search pole hledání v pohledu, new tlačítko nového záznamu, edit tlačítko úpravy otevřeného záznamu.
export const STORAGE_KEY = 'crm.shortcuts.enabled'

// Kontrakt nemá pro zkratky pole v nastavení uživatele, volba se proto drží v prohlížeči.
export const shortcutsEnabled = () => window.localStorage.getItem(STORAGE_KEY) !== 'false'
export const setShortcutsEnabled = (enabled: boolean) => window.localStorage.setItem(STORAGE_KEY, String(enabled))

export const GO_TO: Record<string, string> = { o: '/deals', l: '/leads', z: '/work' }

// Zkratky jedním písmenem se v textovém poli nepoužijí, aby nepřekážely psaní.
export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

export function findMarked(name: string): HTMLElement | null {
  const all = [...document.querySelectorAll<HTMLElement>(`[data-shortcut="${name}"]`)]
  // Prvek mimo otevřený dialog se nepoužije, dialog má přednost.
  const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]')
  return all.find((el) => !el.closest('[aria-hidden="true"]') && (!dialog || dialog.contains(el)) && !(el as HTMLButtonElement).disabled) ?? null
}

// Pohyb o řádek v tabulce nebo seznamu: zkratka pošle šipku prvku s fokusem, bez fokusu zaměří první řádek.
export function moveRow(direction: 1 | -1) {
  const active = document.activeElement as HTMLElement | null
  const grid = active?.closest('[role="grid"]')
  if (grid && active) {
    active.dispatchEvent(new KeyboardEvent('keydown', { key: direction === 1 ? 'ArrowDown' : 'ArrowUp', bubbles: true, cancelable: true }))
    return
  }
  // Tabulka React Aria po zaměření předá fokus prvnímu řádku.
  document.querySelector<HTMLElement>('main [role="grid"]')?.focus()
}
