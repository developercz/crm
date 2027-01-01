// Rozpad bodů v čase (ADR-311). Skóre je součet bodů, z nichž každý stárne s poločasem score_half_life_days. Ukládá se
// přesná hodnota a čas posledního přepočtu, takže přičtení bodů i denní rozpad jsou jen násobení. Celé skóre je
// zaokrouhlená hodnota, nikdy záporná.

const DAY_MS = 86_400_000

export function decayFactor(elapsedMs: number, halfLifeDays: number): number {
  if (elapsedMs <= 0) return 1
  return 0.5 ** (elapsedMs / (halfLifeDays * DAY_MS))
}

// Hodnota v čase now z hodnoty value přepočtené naposledy v čase at.
export function decayedValue(value: number, at: Date, now: Date, halfLifeDays: number): number {
  return value * decayFactor(now.getTime() - at.getTime(), halfLifeDays)
}

// Celé skóre z přesné hodnoty: zaokrouhlení půlky nahoru a spodní mez nula.
export function scoreOf(value: number): number {
  return Math.max(0, Math.floor(value + 0.5))
}

// Nová přesná hodnota po přičtení bodů v čase now. Záporné body skóre sníží, nejvýš na nulu.
export function addPoints(value: number, at: Date, now: Date, halfLifeDays: number, points: number): number {
  return Math.max(0, decayedValue(value, at, now, halfLifeDays) + points)
}
