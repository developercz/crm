import { useEffect, useRef } from 'react'
import { useNavigate } from 'react-router'
import { findMarked, GO_TO, isTyping, moveRow, shortcutsEnabled } from './shortcuts'

// Globální obsluha zkratek (UX 11). Ctrl+K obsluhuje globální hledání samo.
export function useShortcuts(openHelp: () => void) {
  const navigate = useNavigate()
  const pendingG = useRef(0)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!shortcutsEnabled() || e.defaultPrevented) return
      // Uložení formuláře, ve kterém je fokus. Funguje i v textovém poli.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        const form = (document.activeElement as HTMLElement | null)?.closest('form')
        if (form) {
          e.preventDefault()
          form.requestSubmit()
        }
        return
      }
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return
      const key = e.key.toLowerCase()
      if (pendingG.current && Date.now() - pendingG.current < 1500) {
        pendingG.current = 0
        if (GO_TO[key]) {
          e.preventDefault()
          navigate(GO_TO[key])
        }
        return
      }
      if (e.key === '?') {
        e.preventDefault()
        openHelp()
      } else if (key === 'g') {
        pendingG.current = Date.now()
      } else if (e.key === '/') {
        const field = findMarked('search')
        if (field) {
          e.preventDefault()
          field.focus()
        }
      } else if (key === 'n' || key === 'e') {
        const button = findMarked(key === 'n' ? 'new' : 'edit')
        if (button) {
          e.preventDefault()
          button.click()
        }
      } else if (key === 'j' || key === 'k') {
        e.preventDefault()
        moveRow(key === 'j' ? 1 : -1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navigate, openHelp])
}
