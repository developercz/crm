import styles from './ui.module.css'

// Kostra obsahu místo točícího se kolečka (UX 9).
export function Skeleton({ lines = 3, label }: { lines?: number; label: string }) {
  return (
    <div aria-busy="true" aria-label={label} className={styles.skeleton}>
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  )
}
