// Geometrie grafů v SVG bez knihovny (ADR-157, ADR-189). Jen čisté výpočty souřadnic, žádné formátování ani barvy, aby šly
// testovat bez prohlížeče. Popisky a čísla formátuje komponenta přes useI18n.

export type Pad = { top: number; right: number; bottom: number; left: number }
export type Box = { width: number; height: number; pad: Pad }

const round = (n: number) => Math.round(n * 10) / 10

// Osa s „hezkými“ hodnotami 1, 2, 2,5 a 5 × 10^n. U sloupců a koláče začíná osa nulou, aby délka odpovídala hodnotě.
export function niceScale(min: number, max: number, count = 4, includeZero = true): { min: number; max: number; ticks: number[] } {
  let lo = includeZero ? Math.min(0, min) : min
  let hi = includeZero ? Math.max(0, max) : max
  if (lo === hi) {
    const d = Math.abs(hi) || 1
    if (includeZero && hi >= 0) hi = hi + d
    else {
      lo -= d / 2
      hi += d / 2
    }
  }
  const raw = (hi - lo) / count
  const pow = 10 ** Math.floor(Math.log10(raw))
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * pow >= raw) ?? 10) * pow
  const start = Math.floor(lo / step) * step
  const end = Math.ceil(hi / step) * step
  const ticks: number[] = []
  for (let v = start; v <= end + step / 2; v += step) ticks.push(Number(v.toPrecision(12)))
  return { min: start, max: end, ticks }
}

export type Series = { key: string; values: (number | null)[] }

export type BarRect = { series: number; category: number; value: number; x: number; y: number; width: number; height: number }
export type BarLayout = { rects: BarRect[]; ticks: { value: number; y: number }[]; zero: number; categoryX: number[]; band: number }

// Sloupce vedle sebe, nebo skládané (stacked). Záporné hodnoty jdou pod nulovou osu.
export function barLayout(categories: number, series: Series[], stacked: boolean, box: Box): BarLayout {
  const { width, height, pad } = box
  const w = width - pad.left - pad.right
  const h = height - pad.top - pad.bottom
  let min = 0
  let max = 0
  for (let c = 0; c < categories; c++) {
    if (stacked) {
      let pos = 0
      let neg = 0
      for (const s of series) {
        const v = s.values[c] ?? 0
        if (v >= 0) pos += v
        else neg += v
      }
      max = Math.max(max, pos)
      min = Math.min(min, neg)
    } else {
      for (const s of series) {
        const v = s.values[c] ?? 0
        max = Math.max(max, v)
        min = Math.min(min, v)
      }
    }
  }
  const scale = niceScale(min, max)
  const y = (v: number) => pad.top + (1 - (v - scale.min) / (scale.max - scale.min)) * h
  const band = categories ? w / categories : w
  const inner = band * 0.72
  const rects: BarRect[] = []
  const categoryX: number[] = []
  for (let c = 0; c < categories; c++) {
    const left = pad.left + c * band + (band - inner) / 2
    categoryX.push(round(pad.left + c * band + band / 2))
    let pos = 0
    let neg = 0
    series.forEach((s, si) => {
      const v = s.values[c]
      if (v === null || v === undefined) return
      if (stacked) {
        const from = v >= 0 ? pos : neg
        const to = from + v
        if (v >= 0) pos = to
        else neg = to
        const top = y(Math.max(from, to))
        rects.push({ series: si, category: c, value: v, x: round(left), y: round(top), width: round(inner), height: round(Math.abs(y(from) - y(to))) })
      } else {
        const bw = inner / series.length
        const top = y(Math.max(0, v))
        rects.push({ series: si, category: c, value: v, x: round(left + si * bw), y: round(top), width: round(Math.max(1, bw - 1)), height: round(Math.abs(y(0) - y(v))) })
      }
    })
  }
  return { rects, ticks: scale.ticks.map((value) => ({ value, y: round(y(value)) })), zero: round(y(0)), categoryX, band: round(band) }
}

export type LinePoint = { series: number; index: number; value: number; x: number; y: number }
export type LineLayout = { paths: string[]; points: LinePoint[]; ticks: { value: number; y: number }[]; xs: number[] }

// Čáry nad pozicemi na ose x od 0 do 1 (kategorie rovnoměrně, data podle dnů). Chybějící hodnota čáru přeruší.
export function lineLayout(positions: number[], series: Series[], box: Box, includeZero = true): LineLayout | null {
  const values = series.flatMap((s) => s.values.filter((v): v is number => v !== null && v !== undefined))
  if (!values.length || !positions.length) return null
  const { width, height, pad } = box
  const w = width - pad.left - pad.right
  const h = height - pad.top - pad.bottom
  const scale = niceScale(Math.min(...values), Math.max(...values), 4, includeZero)
  const x = (p: number) => round(pad.left + (positions.length === 1 ? 0.5 : p) * w)
  const y = (v: number) => round(pad.top + (1 - (v - scale.min) / (scale.max - scale.min)) * h)
  const points: LinePoint[] = []
  const paths = series.map((s, si) => {
    let d = ''
    let pen = false
    s.values.forEach((v, i) => {
      if (v === null || v === undefined) {
        pen = false
        return
      }
      const px = x(positions[i]!)
      const py = y(v)
      points.push({ series: si, index: i, value: v, x: px, y: py })
      d += `${pen ? 'L' : 'M'}${px} ${py} `
      pen = true
    })
    return d.trim()
  })
  return { paths, points, ticks: scale.ticks.map((value) => ({ value, y: y(value) })), xs: positions.map(x) }
}

export type Slice = { index: number; value: number; share: number; path: string; labelX: number; labelY: number }

// Výseče koláče nebo prstence (inner > 0) od dvanácti hodin po směru hodinových ručiček. Jen nezáporné hodnoty.
export function pieLayout(values: number[], cx: number, cy: number, r: number, inner = 0): Slice[] {
  const sum = values.reduce((a, b) => a + b, 0)
  if (sum <= 0) return []
  const point = (angle: number, radius: number) => [round(cx + radius * Math.sin(angle)), round(cy - radius * Math.cos(angle))] as const
  let angle = 0
  return values.map((value, index) => {
    const share = value / sum
    const start = angle
    const end = angle + share * Math.PI * 2
    angle = end
    const large = end - start > Math.PI ? 1 : 0
    // Celý kruh nejde nakreslit jedním obloukem, rozdělí se na dva.
    const full = share >= 0.9999
    const mid = (start + end) / 2
    const [lx, ly] = point(mid, inner ? (r + inner) / 2 : r * 0.62)
    let path: string
    if (full) {
      const [ax, ay] = point(0, r)
      const [bx, by] = point(Math.PI, r)
      path = `M${ax} ${ay} A${r} ${r} 0 1 1 ${bx} ${by} A${r} ${r} 0 1 1 ${ax} ${ay} Z`
      if (inner) {
        const [ix, iy] = point(0, inner)
        const [jx, jy] = point(Math.PI, inner)
        path += ` M${ix} ${iy} A${inner} ${inner} 0 1 0 ${jx} ${jy} A${inner} ${inner} 0 1 0 ${ix} ${iy} Z`
      }
    } else {
      const [sx, sy] = point(start, r)
      const [ex, ey] = point(end, r)
      if (inner) {
        const [isx, isy] = point(start, inner)
        const [iex, iey] = point(end, inner)
        path = `M${sx} ${sy} A${r} ${r} 0 ${large} 1 ${ex} ${ey} L${iex} ${iey} A${inner} ${inner} 0 ${large} 0 ${isx} ${isy} Z`
      } else {
        path = `M${cx} ${cy} L${sx} ${sy} A${r} ${r} 0 ${large} 1 ${ex} ${ey} Z`
      }
    }
    return { index, value, share, path, labelX: lx, labelY: ly }
  })
}

// Kolik popisků osy x se vejde, aby se nepřekrývaly: každý n-tý, první a poslední vždy.
export function labelStep(count: number, width: number, labelWidth = 72): number {
  if (count <= 1) return 1
  return Math.max(1, Math.ceil((count * labelWidth) / Math.max(1, width)))
}
