import styles from './ui.module.css'

// Kostra obsahu místo točícího se kolečka (UX 9). Čtečka obrazovky ohlásí stav načítání jako status,
// samotné pruhy kostry jsou jen vizuální.
export function Skeleton({ lines = 3, label }: { lines?: number; label: string }) {
  return (
    <div role="status" aria-busy="true" className={styles.skeleton}>
      <span className="visually-hidden">{label}</span>
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} aria-hidden="true" />
      ))}
    </div>
  )
}
