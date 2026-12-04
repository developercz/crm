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

// Pohyb o řádek v tabulce hlavního obsahu. Zaměří přímo sousední řádek, tabulka React Aria si podle fokusu
// sama nastaví aktuální řádek, takže pak funguje Enter i šipky. Bez fokusu v tabulce zaměří první řádek.
export function moveRow(direction: 1 | -1) {
  const active = document.activeElement as HTMLElement | null
  const grid = active?.closest<HTMLElement>('[role="grid"]') ?? document.querySelector<HTMLElement>('main [role="grid"]')
  if (!grid) return
  // Řádek záhlaví nemá buňky dat, jen záhlaví sloupců.
  const rows = [...grid.querySelectorAll<HTMLElement>('[role="row"]')].filter((r) => r.querySelector('[role="rowheader"], [role="gridcell"]'))
  if (!rows.length) return
  const current = active ? rows.findIndex((r) => r.contains(active)) : -1
  const target = current < 0 ? rows[0]! : rows[Math.min(rows.length - 1, Math.max(0, current + direction))]!
  target.focus()
}
