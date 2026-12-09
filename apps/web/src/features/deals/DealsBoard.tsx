import { useRef, useState } from 'react'
import { Link } from 'react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, GridList, GridListItem, isTextDropItem, Menu, MenuItem, MenuTrigger, Popover, useDragAndDrop } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Deal, DealStageChange, Pipeline, Stage } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { openStages } from './stages'
import { sumAmounts } from './money'
import ui from '../../components/ui.module.css'
import styles from './Board.module.css'

const DEAL_TYPE = 'application/x-crm-deal'

// Tabule pipeline (UX 5, 6.4): otevřené obchody ve sloupcích podle fáze. Přetažení karty je stejný přechod jako
// v pruhu fází a stejně ho kontroluje API včetně bran. Odmítnutý přesun nechá kartu na místě a ukáže důvod.
// Tažení umí i klávesnice (React Aria) a každá karta má tlačítko Přesunout jako alternativu k tažení (WCAG 2.5.7).
// Uzavření výhrou nebo prohrou zůstává na stránce obchodu, protože potřebuje datum a důvod.
export function DealsBoard({ pipeline }: { pipeline: Pipeline }) {
  const t = useT()
  const api = useApi()
  const { can } = useSession()
  const queryClient = useQueryClient()
  const list = usePaged<Deal>(['deals'], '/v1/deals', { status: 'open', pipeline_id: pipeline.id, limit: 200 })
  const stages = openStages(pipeline)
  const [failed, setFailed] = useState<{ deal: string; error: unknown } | null>(null)
  const [paused, setPaused] = useState<string | null>(null)
  const keyRef = useRef(new Map<string, string>())
  const move = useMutation({
    mutationFn: ({ deal, stage }: { deal: Deal; stage: Stage }) => {
      // Jeden Idempotency-Key na jeden pokus o přesun konkrétního obchodu do konkrétní fáze (UX 9).
      const attempt = `${deal.id}:${stage.id}:${deal.version}`
      if (!keyRef.current.has(attempt)) keyRef.current.set(attempt, crypto.randomUUID())
      return api.post<Deal>(`/v1/deals/${deal.id}/stage`, { stage_id: stage.id } satisfies DealStageChange, { idempotencyKey: keyRef.current.get(attempt)!, ifMatch: deal.version })
    },
    onMutate: () => setFailed(null),
    onSuccess: async (updated) => {
      queryClient.setQueryData(['deal', updated.id], updated)
      await queryClient.invalidateQueries({ queryKey: ['deals'] })
    },
    onError: (error, { deal }) => setFailed({ deal: deal.name, error }),
  })
  const writable = can('crm:deals:write')
  const moveTo = (dealId: string, stage: Stage) => {
    const deal = list.items.find((d) => d.id === dealId)
    if (!deal || deal.stage_id === stage.id) return
    // Pozastavený obchod fázi nemění, dokud se neobnoví (ADR-48). Tabule to řekne místo tichého návratu karty.
    if (deal.on_hold) {
      setFailed(null)
      setPaused(deal.name)
      return
    }
    setPaused(null)
    move.mutate({ deal, stage })
  }

  if (list.isPending) return <Skeleton lines={5} label={t('common.loading')} />
  return (
    <>
      <ProblemAlert error={list.error} />
      {paused ? (
        <p role="alert" className={ui.alert}>
          {t('deals.board_paused', { name: paused })}
        </p>
      ) : null}
      {failed ? (
        <div className={styles.failed}>
          <p className={ui.hint}>{t('deals.board_move_failed', { name: failed.deal })}</p>
          <ProblemAlert error={failed.error} listErrors />
        </div>
      ) : null}
      <div className={styles.board} aria-busy={move.isPending}>
        {stages.map((stage) => (
          <StageColumn
            key={stage.id}
            stage={stage}
            stages={stages}
            deals={list.items.filter((d) => d.stage_id === stage.id)}
            writable={writable}
            onMove={moveTo}
          />
        ))}
      </div>
      {list.hasNextPage ? (
        <Button className={ui.button} onPress={() => void list.fetchNextPage()} isDisabled={list.isFetchingNextPage}>
          {t('common.load_more')}
        </Button>
      ) : null}
    </>
  )
}

function StageColumn({ stage, stages, deals, writable, onMove }: { stage: Stage; stages: Stage[]; deals: Deal[]; writable: boolean; onMove(dealId: string, stage: Stage): void }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf, users } = useUsers()
  const name = localized(stage.name, stage.name_translations, i18n.locale)
  const { dragAndDropHooks } = useDragAndDrop({
    isDisabled: !writable,
    getItems: (keys) => [...keys].map((k) => ({ [DEAL_TYPE]: String(k), 'text/plain': deals.find((d) => d.id === k)?.name ?? '' })),
    acceptedDragTypes: [DEAL_TYPE],
    getDropOperation: () => 'move',
    async onRootDrop(e) {
      for (const item of e.items.filter(isTextDropItem)) onMove(await item.getText(DEAL_TYPE), stage)
    },
  })
  // Součet po měnách, bez přepočtu kurzem (ADR-77), v celých setinách bez chyb plovoucí čárky.
  const byCurrency = new Map<string, string[]>()
  for (const d of deals) byCurrency.set(d.amount.currency, [...(byCurrency.get(d.amount.currency) ?? []), d.amount.amount])
  const totals = [...byCurrency].map(([currency, amounts]) => [currency, sumAmounts(amounts)] as const)
  const id = `column-${stage.id}`
  return (
    <section className={styles.column} aria-labelledby={id}>
      <header className={styles.columnHead}>
        <h2 id={id} className={styles.columnTitle}>
          {name}
          {(stage.gates ?? []).length ? (
            <span className={styles.gate} title={t('deals.gate_title', { gates: (stage.gates ?? []).map((g) => t('deals.gate_type', { type: g.process_type })).join(', ') })}>
              {' '}◆<span className="visually-hidden">{t('deals.gate_title', { gates: (stage.gates ?? []).map((g) => t('deals.gate_type', { type: g.process_type })).join(', ') })}</span>
            </span>
          ) : null}
        </h2>
        <p className={styles.columnMeta}>
          {t('deals.board_count', { count: deals.length })}
          {totals.map(([currency, sum]) => ` · ${i18n.money(sum, currency)}`).join('')}
        </p>
      </header>
      <GridList
        aria-labelledby={id}
        items={deals}
        dragAndDropHooks={dragAndDropHooks}
        className={styles.cards}
        dependencies={[users, stages, writable]}
        renderEmptyState={() => <p className={styles.empty}>{t('deals.board_empty')}</p>}
      >
        {(d) => (
          <GridListItem id={d.id} textValue={d.name} className={styles.card}>
            <div className={styles.cardMain}>
              <Link to={`/deals/${d.id}`} className={styles.cardTitle}>
                {d.on_hold ? (
                  <span title={t('deals.on_hold')}>
                    <span aria-hidden="true">⏸ </span>
                    <span className="visually-hidden">{t('deals.on_hold')}: </span>
                  </span>
                ) : null}
                {d.name}
              </Link>
              <span className={styles.cardMeta}>{d.account_name ?? ''}</span>
              <span>{i18n.money(d.amount.amount, d.amount.currency)}</span>
              <span className={styles.cardMeta}>
                {d.expected_close_date ? `${i18n.date(d.expected_close_date)} · ` : ''}
                {nameOf(d.owner_id)}
              </span>
            </div>
            {writable && !d.on_hold ? (
              <MenuTrigger>
                <Button className={styles.moveButton} aria-label={t('deals.board_move_named', { name: d.name })}>
                  {t('deals.board_move')}
                </Button>
                <Popover className={ui.popover}>
                  <Menu className={ui.listBox} onAction={(key) => onMove(d.id, stages.find((s) => s.id === key)!)}>
                    {stages
                      .filter((s) => s.id !== d.stage_id)
                      .map((s) => (
                        <MenuItem key={s.id} id={s.id} className={ui.option}>
                          {localized(s.name, s.name_translations, i18n.locale)}
                        </MenuItem>
                      ))}
                  </Menu>
                </Popover>
              </MenuTrigger>
            ) : null}
          </GridListItem>
        )}
      </GridList>
    </section>
  )
}
