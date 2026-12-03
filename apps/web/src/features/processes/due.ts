// Lhůta podprocesu pro frontu: po lhůtě, nebo kolik zbývá v hodinách či dnech (UX 7).
export type Due = { overdue: boolean; hours: number; days: number }

export function dueOf(dueAt: string | null | undefined, now = Date.now()): Due | null {
  if (!dueAt) return null
  const ms = new Date(dueAt).getTime() - now
  const hours = Math.max(0, Math.ceil(ms / 3_600_000))
  return { overdue: ms < 0, hours, days: Math.ceil(hours / 24) }
}
