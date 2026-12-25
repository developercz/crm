import type { Deal, GateStatus, Pipeline } from '../../api/types'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { openStages, stageState } from './stages'
import styles from '../../components/steps.module.css'

export type StageTarget = { kind: 'stage'; stageId: string } | { kind: 'close' }

const ICON = { done: '✓', current: '●', future: '○' } as const

// Pruh fází obchodu (UX 6.4). Se stavem bran z API má zámek jen fáze, jejíž brána obchod opravdu nesplňuje, a popis
// říká, co chybí (ADR-119). Bez stavu bran, například pro řešitele mimo rozsah dat, nese značku každá fáze s branou
// podle konfigurace pipeline (ADR-49, ADR-72). Výběr fáze jen označí cíl, přechod spustí akce pod pruhem.
export function StageBar({ deal, pipeline, selected, onSelect, interactive, gateStatus }: { deal: Deal; pipeline: Pipeline; selected: StageTarget | null; onSelect(t: StageTarget): void; interactive: boolean; gateStatus?: Map<string, GateStatus[]> }) {
  const t = useT()
  const i18n = useI18n()
  const { locale } = i18n
  const stages = openStages(pipeline)
  const closeLabel = deal.status === 'won' ? t('deals.closed_won') : deal.status === 'lost' ? t('deals.closed_lost') : t('deals.stage_close')
  const closeState = deal.status === 'open' ? 'future' : 'current'
  const isSelected = (target: StageTarget) => (selected?.kind === 'close' ? target.kind === 'close' : target.kind === 'stage' && selected?.kind === 'stage' && selected.stageId === target.stageId)

  const unmetText = (stageId: string) =>
    (gateStatus?.get(stageId) ?? []).filter((g) => !g.satisfied).map((g) => t('deals.gate_unmet_item', { type: g.process_type, reason: g.reason }))
  const step = (key: string, target: StageTarget, label: string, state: 'done' | 'current' | 'future', gates: string[], unmet: string[] = []) => (
    <li key={key} className={styles.step} data-state={state}>
      <button
        type="button"
        className={styles.stepButton}
        aria-current={state === 'current' ? 'step' : undefined}
        aria-pressed={interactive ? isSelected(target) : undefined}
        disabled={!interactive}
        onClick={() => onSelect(target)}
        title={unmet.length ? t('deals.gate_missing', { gates: i18n.list(unmet) }) : gates.length ? t('deals.gate_title', { gates: i18n.list(gates) }) : undefined}
      >
        <span aria-hidden="true">{ICON[state]}</span> {label}
        {unmet.length ? <span className={styles.gate} aria-hidden="true">🔒</span> : gates.length ? <span className={styles.gate} aria-hidden="true">◆</span> : null}
        <span className="visually-hidden">
          {', '}
          {t(`deals.stage_state_${state}`)}
          {unmet.length ? `, ${t('deals.gate_missing', { gates: i18n.list(unmet) })}` : gates.length ? `, ${t('deals.gate_title', { gates: i18n.list(gates) })}` : ''}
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
            // Se stavem bran z API se konfigurace neukazuje, značku nese jen nesplněná brána.
            gateStatus ? [] : (s.gates ?? []).map((g) => t('deals.gate_type', { type: g.process_type })),
            unmetText(s.id),
          ),
        )}
        {step('close', { kind: 'close' }, closeLabel, closeState, [], deal.status === 'open' ? unmetText(pipeline.stages.find((x) => x.is_won && !x.archived)?.id ?? '') : [])}
      </ol>
    </nav>
  )
}
