const pad = (n: number) => String(n).padStart(2, '0')

// Hodnota pro pole datetime-local v místním čase prohlížeče (RRRR-MM-DDTHH:MM).
export function localDateTime(date = new Date()): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// Hodnota pole datetime-local jako okamžik ISO 8601 pro API. Pole nese místní čas prohlížeče.
export function toInstant(local: string): string {
  return new Date(local).toISOString()
}
