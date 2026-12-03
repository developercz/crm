import type { Deal, Pipeline } from '../../api/types'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { openStages, stageState } from './stages'
import styles from '../../components/steps.module.css'

export type StageTarget = { kind: 'stage'; stageId: string } | { kind: 'close' }

const ICON = { done: '✓', current: '●', future: '○' } as const

// Pruh fází obchodu (UX 6.4). Fáze s branou nese značku a popis, co brána vyžaduje (ADR-49, ADR-72).
// Výběr fáze jen označí cíl, přechod spustí akce pod pruhem.
export function StageBar({ deal, pipeline, selected, onSelect, interactive }: { deal: Deal; pipeline: Pipeline; selected: StageTarget | null; onSelect(t: StageTarget): void; interactive: boolean }) {
  const t = useT()
  const { locale } = useI18n()
  const stages = openStages(pipeline)
  const closeLabel = deal.status === 'won' ? t('deals.closed_won') : deal.status === 'lost' ? t('deals.closed_lost') : t('deals.stage_close')
  const closeState = deal.status === 'open' ? 'future' : 'current'
  const isSelected = (target: StageTarget) => (selected?.kind === 'close' ? target.kind === 'close' : target.kind === 'stage' && selected?.kind === 'stage' && selected.stageId === target.stageId)

  const step = (key: string, target: StageTarget, label: string, state: 'done' | 'current' | 'future', gates: string[]) => (
    <li key={key} className={styles.step} data-state={state}>
      <button
        type="button"
        className={styles.stepButton}
        aria-current={state === 'current' ? 'step' : undefined}
        aria-pressed={interactive ? isSelected(target) : undefined}
        disabled={!interactive}
        onClick={() => onSelect(target)}
        title={gates.length ? t('deals.gate_title', { gates: gates.join(', ') }) : undefined}
      >
        <span aria-hidden="true">{ICON[state]}</span> {label}
        {gates.length ? <span className={styles.gate} aria-hidden="true">◆</span> : null}
        <span className="visually-hidden">
          {', '}
          {t(`deals.stage_state_${state}`)}
          {gates.length ? `, ${t('deals.gate_title', { gates: gates.join(', ') })}` : ''}
        </span>
      </button>
    </li>
  )

  return (
    <nav aria-label={t('deals.stage_bar')}>
      <ol className={styles.bar}>
        {stages.map((s) =>
          step(
            s.id,
            { kind: 'stage', stageId: s.id },
            localized(s.name, s.name_translations, locale),
            stageState(deal, stages, s),
            (s.gates ?? []).map((g) => t('deals.gate_type', { type: g.process_type })),
          ),
        )}
        {step('close', { kind: 'close' }, closeLabel, closeState, [])}
      </ol>
    </nav>
  )
}
