import { useEffect, useRef, type RefObject } from 'react'
import { useLocation } from 'react-router'

// Přístupnost změn obrazovky (WCAG 2.4.2, 2.4.3).
// - Titulek karty je nadpis obrazovky a název aplikace, aby šly karty a historie rozlišit.
// - Po přechodu na jinou obrazovku přejde fokus na její nadpis, čtečka ho oznámí a klávesnice pokračuje od obsahu.
//   Změna jen parametrů adresy, například filtru nebo řazení, fokus nepřesouvá.
// - Když zmizí prvek s fokusem a fokus nevrátí ani zavíraný dialog, například tlačítko, které otevřelo dialog
//   a po akci už neexistuje, fokus se vrátí na nadpis obrazovky místo na začátek stránky.
export function useRouteFocus(main: RefObject<HTMLElement | null>, appName: string) {
  const { pathname } = useLocation()
  const first = useRef(true)
  const pending = useRef(false)
  const interacted = useRef(false)

  useEffect(() => {
    const root = main.current
    if (!root) return
    const heading = () => root.querySelector<HTMLElement>('h1')
    const focusHeading = () => {
      const h = heading()
      if (!h) return false
      if (!h.hasAttribute('tabindex')) h.setAttribute('tabindex', '-1')
      h.focus({ preventScroll: false })
      return true
    }
    const sync = () => {
      const text = heading()?.textContent?.trim()
      const title = text ? `${text} · ${appName}` : appName
      if (document.title !== title) document.title = title
      if (pending.current && focusHeading()) pending.current = false
    }
    const observer = new MutationObserver(sync)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    sync()
    return () => observer.disconnect()
  }, [main, appName])

  // Přesměrování při načtení aplikace fokus nepřesouvá, jen navigace, kterou spustil uživatel.
  useEffect(() => {
    const mark = () => {
      interacted.current = true
    }
    document.addEventListener('pointerdown', mark, { capture: true, once: true })
    document.addEventListener('keydown', mark, { capture: true, once: true })
    return () => {
      document.removeEventListener('pointerdown', mark, { capture: true })
      document.removeEventListener('keydown', mark, { capture: true })
    }
  }, [])

  useEffect(() => {
    if (first.current || !interacted.current) {
      first.current = false
      return
    }
    pending.current = true
    const h = main.current?.querySelector<HTMLElement>('h1')
    if (h) {
      if (!h.hasAttribute('tabindex')) h.setAttribute('tabindex', '-1')
      h.focus()
      pending.current = false
    }
  }, [pathname, main])

  // Odstranění prvku s fokusem nevyvolá focusout, proto se hlídá poslední zaměřený prvek a změny stránky.
  useEffect(() => {
    let last: Element | null = null
    let frame = 0
    const track = (e: FocusEvent) => {
      last = e.target as Element
    }
    const lost = () => !!last && !last.isConnected && (!document.activeElement || document.activeElement === document.body)
    const rescue = () => {
      frame = 0
      if (!lost()) return
      const h = main.current?.querySelector<HTMLElement>('h1')
      if (!h) return
      last = null
      if (!h.hasAttribute('tabindex')) h.setAttribute('tabindex', '-1')
      h.focus()
    }
    // Zavřený dialog vrací fokus na prvek, který ho otevřel, v requestAnimationFrame naplánovaném při odpojení (React Aria FocusScope).
    // Záchrana proto běží až v dalším snímku, aby obnovu fokusu nepředběhla. Snímky se volají v pořadí naplánování.
    const observer = new MutationObserver(() => {
      if (lost() && !frame) frame = requestAnimationFrame(rescue)
    })
    document.addEventListener('focusin', track)
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      document.removeEventListener('focusin', track)
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
    }
  }, [main])
}
