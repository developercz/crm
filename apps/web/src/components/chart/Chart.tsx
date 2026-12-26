import { useId, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useI18n } from '../../i18n/I18n'
import { barLayout, labelStep, lineLayout, pieLayout, type Box } from './geometry'
import styles from './Chart.module.css'

// Společná komponenta grafů pro reporty, dashboardy a kurzy měn (ADR-157, ADR-189). Čisté SVG bez knihovny a bez atributu
// style, takže projde CSP bez unsafe-inline: barvy a vzory jsou třídy CSS a prezentační atributy. Graf je obrázek
// (role img) s názvem a textovým popisem, přesné hodnoty nese tabulka, kterou obrazovka nabídne vedle grafu. Informaci
// nenese jen barva: řady mají v legendě název, sloupce a výseče vzor a hodnotu, čáry tvar značky. Klávesnicí se graf
// prochází šipkami, aktuální hodnota se čte z textu pod grafem (aria-live).

export type ChartKind = 'bar' | 'line' | 'pie' | 'donut'
export type ChartSeries = { key: string; label: string; values: (number | null)[] }
export type ChartProps = {
  kind: ChartKind
  title: string
  summary: string
  categories: string[]
  series: ChartSeries[]
  stacked?: boolean
  // Pozice kategorií na ose x od 0 do 1 u čárového grafu, například podle dnů. Bez nich rovnoměrně.
  positions?: number[]
  format(value: number): string
  // Osa y čárového grafu bez nuly, například kurz měny.
  includeZero?: boolean
  // Popisky osy x: všechny, které se vejdou, nebo jen první a poslední.
  xLabels?: 'fit' | 'ends'
  // Značky bodů čárového grafu: všechny, nebo jen poslední bod.
  dots?: 'all' | 'last'
  caption?: ReactNode
}

export const MAX_SERIES = 8
const W = 640
const H = 260
const BOX: Box = { width: W, height: H, pad: { top: 16, right: 16, bottom: 40, left: 72 } }
const SHAPES = ['circle', 'square', 'triangle', 'diamond', 'triangleDown', 'cross', 'circle', 'square']

const short = (s: string, max = 14) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

function Marker({ shape, x, y, className }: { shape: string; x: number; y: number; className: string }) {
  const r = 4.5
  if (shape === 'circle') return <circle cx={x} cy={y} r={r} className={className} />
  if (shape === 'square') return <rect x={x - r} y={y - r} width={2 * r} height={2 * r} className={className} />
  if (shape === 'triangle') return <path d={`M${x} ${y - r - 1} L${x + r + 1} ${y + r} L${x - r - 1} ${y + r} Z`} className={className} />
  if (shape === 'triangleDown') return <path d={`M${x} ${y + r + 1} L${x + r + 1} ${y - r} L${x - r - 1} ${y - r} Z`} className={className} />
  if (shape === 'diamond') return <path d={`M${x} ${y - r - 1} L${x + r + 1} ${y} L${x} ${y + r + 1} L${x - r - 1} ${y} Z`} className={className} />
  return <path d={`M${x - r} ${y - r} L${x + r} ${y + r} M${x + r} ${y - r} L${x - r} ${y + r}`} className={`${className} ${styles.crossMark}`} />
}

// Vzory výplní pro rozlišení řad bez barvy. První řada je plná, další mají šrafování, tečky nebo mřížku.
function Patterns({ id }: { id: string }) {
  const lines = [
    null,
    <path d="M0 8 L8 0" />,
    <circle cx="4" cy="4" r="1.4" />,
    <path d="M0 4 H8" />,
    <path d="M4 0 V8" />,
    <path d="M0 0 L8 8" />,
    <path d="M0 4 H8 M4 0 V8" />,
    <path d="M0 8 L8 0 M0 0 L8 8" />,
  ]
  return (
    <defs>
      {lines.map((shape, i) =>
        shape ? (
          <pattern key={i} id={`${id}-p${i}`} width="8" height="8" patternUnits="userSpaceOnUse" className={styles.pattern}>
            {shape}
          </pattern>
        ) : null,
      )}
    </defs>
  )
}

type Active = { series: number; index: number } | null

export function Chart(props: ChartProps) {
  const i18n = useI18n()
  const { t } = i18n
  const raw = useId()
  const id = `c${raw.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const [active, setActive] = useState<Active>(null)
  const { kind, categories, series, format } = props
  const points: { series: number; index: number }[] = []
  if (kind === 'pie' || kind === 'donut') categories.forEach((_, i) => points.push({ series: 0, index: i }))
  else series.forEach((s, si) => s.values.forEach((v, i) => v !== null && v !== undefined && points.push({ series: si, index: i })))
  if (kind === 'bar' || kind === 'line') points.sort((a, b) => a.index - b.index || a.series - b.series)
  const pos = active ? points.findIndex((p) => p.series === active.series && p.index === active.index) : -1

  const onKey = (e: KeyboardEvent) => {
    if (!points.length) return
    const go = (i: number) => {
      e.preventDefault()
      setActive(points[Math.max(0, Math.min(points.length - 1, i))]!)
    }
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') go(pos + 1)
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') go(pos < 0 ? points.length - 1 : pos - 1)
    else if (e.key === 'Home') go(0)
    else if (e.key === 'End') go(points.length - 1)
    else if (e.key === 'Escape') setActive(null)
  }

  const readout = (() => {
    if (!active) return t('chart.keyboard_hint')
    const value = (kind === 'pie' || kind === 'donut' ? series[0]!.values[active.index] : series[active.series]!.values[active.index]) ?? null
    const category = categories[active.index] ?? ''
    if (kind === 'pie' || kind === 'donut') {
      const sum = series[0]!.values.reduce<number>((a, b) => a + (b ?? 0), 0)
      return t('chart.readout_share', { category, value: value === null ? '' : format(value), share: i18n.percent(sum ? (value ?? 0) / sum : 0, 1) })
    }
    const text = value === null ? t('chart.no_value') : format(value)
    return series.length > 1 ? t('chart.readout_series', { category, series: series[active.series]!.label, value: text }) : t('chart.readout', { category, value: text })
  })()
  const hover = (series: number, index: number) => ({ onPointerEnter: () => setActive({ series, index }) })
  const isActive = (s: number, i: number) => !!active && active.series === s && active.index === i

  let body: ReactNode = null
  const plotW = W - BOX.pad.left - BOX.pad.right
  const axis = (ticks: { value: number; y: number }[]) =>
    ticks.map((tick) => (
      <g key={tick.value}>
        <line x1={BOX.pad.left} x2={W - BOX.pad.right} y1={tick.y} y2={tick.y} className={styles.grid} />
        <text x={BOX.pad.left - 6} y={tick.y + 4} textAnchor="end" className={styles.axis}>
          {format(tick.value)}
        </text>
      </g>
    ))
  const xAxis = (xs: number[]) => {
    const step = props.xLabels === 'ends' ? Math.max(1, xs.length - 1) : labelStep(xs.length, plotW)
    return xs.map((x, i) =>
      i % step === 0 || (props.xLabels === 'ends' && i === xs.length - 1) ? (
        <text key={i} x={x} y={H - BOX.pad.bottom + 18} textAnchor={props.xLabels === 'ends' ? (i === 0 ? 'start' : 'end') : 'middle'} className={styles.axis}>
          {short(categories[i] ?? '')}
        </text>
      ) : null,
    )
  }

  if (kind === 'bar') {
    const layout = barLayout(categories.length, series, !!props.stacked, BOX)
    const labels = !props.stacked && series.length === 1 && categories.length <= 12
    body = (
      <>
        {axis(layout.ticks)}
        {layout.rects.map((r) => (
          <g key={`${r.series}-${r.category}`} {...hover(r.series, r.category)}>
            <rect x={r.x} y={r.y} width={r.width} height={Math.max(r.height, 0.5)} className={`${styles[`s${r.series % MAX_SERIES}`]} ${styles.bar} ${isActive(r.series, r.category) ? styles.active : ''}`} />
            {r.series % MAX_SERIES ? <rect x={r.x} y={r.y} width={r.width} height={Math.max(r.height, 0.5)} fill={`url(#${id}-p${r.series % MAX_SERIES})`} className={styles.overlay} /> : null}
            {labels ? (
              <text x={r.x + r.width / 2} y={r.value >= 0 ? r.y - 4 : r.y + r.height + 12} textAnchor="middle" className={styles.value}>
                {format(r.value)}
              </text>
            ) : null}
          </g>
        ))}
        <line x1={BOX.pad.left} x2={W - BOX.pad.right} y1={layout.zero} y2={layout.zero} className={styles.zero} />
        {xAxis(layout.categoryX)}
      </>
    )
  } else if (kind === 'line') {
    const positions = props.positions ?? categories.map((_, i) => (categories.length > 1 ? i / (categories.length - 1) : 0))
    const layout = lineLayout(positions, series, BOX, props.includeZero ?? true)
    if (layout) {
      const dotsAll = (props.dots ?? 'all') === 'all' && categories.length <= 60
      body = (
        <>
          {axis(layout.ticks)}
          {layout.paths.map((d, si) => (
            <path key={si} d={d} className={`${styles.line} ${styles[`l${si % MAX_SERIES}`]} ${si % 2 ? styles.dashed : ''}`} />
          ))}
          {layout.points.map((p) =>
            dotsAll || isActive(p.series, p.index) || (p.series === series.length - 1 && p.index === positions.length - 1) ? (
              <g key={`${p.series}-${p.index}`} {...hover(p.series, p.index)}>
                <Marker shape={SHAPES[p.series % SHAPES.length]!} x={p.x} y={p.y} className={`${styles[`s${p.series % MAX_SERIES}`]} ${styles.marker} ${isActive(p.series, p.index) ? styles.active : ''}`} />
              </g>
            ) : null,
          )}
          {xAxis(layout.xs)}
        </>
      )
    }
  } else {
    const values = series[0]!.values.map((v) => Math.max(0, v ?? 0))
    const r = (H - 24) / 2
    const slices = pieLayout(values, W / 2, H / 2, r, kind === 'donut' ? r * 0.55 : 0)
    body = slices.map((s) => (
      <g key={s.index} {...hover(0, s.index)}>
        <path d={s.path} className={`${styles[`s${s.index % MAX_SERIES}`]} ${styles.slice} ${isActive(0, s.index) ? styles.active : ''}`} fillRule="evenodd" />
        {s.index % MAX_SERIES ? <path d={s.path} fill={`url(#${id}-p${s.index % MAX_SERIES})`} className={styles.overlay} fillRule="evenodd" /> : null}
        {s.share >= 0.08 ? (
          <text x={s.labelX} y={s.labelY + 4} textAnchor="middle" className={styles.sliceLabel}>
            {i18n.percent(s.share, 0)}
          </text>
        ) : null}
      </g>
    ))
  }

  const legend = kind === 'pie' || kind === 'donut' ? categories.map((c, i) => ({ key: String(i), label: c, value: series[0]!.values[i] ?? null, index: i })) : series.length > 1 ? series.map((s, i) => ({ key: s.key, label: s.label, value: null, index: i })) : []
  return (
    <figure className={styles.figure}>
      <div className={styles.explore} tabIndex={0} role="group" aria-label={t('chart.explore', { title: props.title })} aria-describedby={`${id}-readout`} onKeyDown={onKey} onBlur={() => setActive(null)} onPointerLeave={() => setActive(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-labelledby={`${id}-title ${id}-desc`} className={styles.svg}>
          <title id={`${id}-title`}>{props.title}</title>
          <desc id={`${id}-desc`}>{props.summary}</desc>
          <Patterns id={id} />
          <g aria-hidden="true">{body}</g>
        </svg>
      </div>
      <p id={`${id}-readout`} className={styles.readout} aria-live="polite">
        {readout}
      </p>
      {legend.length ? (
        <ul className={styles.legend} aria-label={t('chart.legend')}>
          {legend.map((l) => (
            <li key={l.key}>
              <svg viewBox="0 0 16 16" className={styles.swatch} aria-hidden="true">
                <rect x="1" y="1" width="14" height="14" className={styles[`s${l.index % MAX_SERIES}`]} />
                {l.index % MAX_SERIES ? <rect x="1" y="1" width="14" height="14" fill={`url(#${id}-p${l.index % MAX_SERIES})`} className={styles.overlay} /> : null}
              </svg>
              <span>{l.value !== null ? t('chart.legend_value', { label: l.label, value: format(l.value) }) : l.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {props.caption ? <figcaption className={styles.caption}>{props.caption}</figcaption> : null}
    </figure>
  )
}
