import type { ReactNode } from 'react'
import styles from './ui.module.css'

// Prázdný stav má krátký text a jednu hlavní akci (UX 9).
export function EmptyState({ text, action }: { text: string; action?: ReactNode }) {
  return (
    <div className={styles.empty}>
      <p>{text}</p>
      {action}
    </div>
  )
}
