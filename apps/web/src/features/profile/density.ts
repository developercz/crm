// Hustota zobrazení (UX 14). Výchozí je kompaktní, pohodlná je volba v profilu. Je to nastavení prohlížeče.
export type Density = 'compact' | 'comfortable'
const KEY = 'crm.density'

export const storedDensity = (): Density => (window.localStorage.getItem(KEY) === 'comfortable' ? 'comfortable' : 'compact')

export function applyDensity(d: Density) {
  window.localStorage.setItem(KEY, d)
  document.documentElement.dataset.density = d
}
