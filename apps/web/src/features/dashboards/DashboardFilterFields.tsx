import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useApi } from '../../api/ApiContext'
import type { DashboardFilter, Team } from '../../api/types'
import { useLegalEntities, useUsers } from '../../api/hooks'
import { useI18n } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { Choice } from '../reports/controls'
import { RecordPicker } from '../reports/RecordPicker'
import type { PickableRef } from '../reports/model'
import styles from './Dashboards.module.css'

// Pole filtru dashboardu (ADR-190): období, tým, vlastník, subjekt a konkrétní záznam hledáním (ADR-192). Filtr se použije
// jen na komponenty, jejichž entita má odpovídající pole, a rozsah dat nikdy nerozšíří.
const NONE = 'none'
const UNITS = ['week', 'month', 'quarter', 'year'] as const
const KINDS: PickableRef[] = ['account', 'contact', 'lead', 'deal']

export function DashboardFilterFields({ value, onChange }: { value: DashboardFilter; onChange(f: DashboardFilter): void }) {
  const { t } = useI18n()
  const api = useApi()
  const { can } = useSession()
  const users = useUsers(can('crm:users:read'))
  const teams = useQuery({ queryKey: ['teams', 'active'], enabled: can('crm:users:read'), queryFn: () => api.get<{ items: Team[] }>('/v1/org/teams') })
  const entities = useLegalEntities()
  const set = (patch: Partial<DashboardFilter>) => {
    const next: DashboardFilter = { ...value, ...patch }
    for (const k of Object.keys(next) as (keyof DashboardFilter)[]) if (next[k] === null || next[k] === undefined) delete next[k]
    onChange(next)
  }
  const [kind, setKind] = useState<PickableRef | null>(value.record?.kind ?? null)
  const period = value.period ? `${value.period.unit}:${value.period.offset}` : NONE
  const activeEntities = (entities.data?.items ?? []).filter((e) => e.status === 'active')
  const activeTeams = (teams.data?.items ?? []).filter((x) => x.status === 'active')
  return (
    <div className={styles.filterFields}>
      <Choice
        label={t('dashboards.filter_period')}
        value={period}
        onChange={(k) => {
          if (k === NONE) return set({ period: null })
          const [unit, offset] = k.split(':')
          set({ period: { unit: unit as (typeof UNITS)[number], offset: Number(offset) } })
        }}
        options={[{ id: NONE, label: t('dashboards.filter_any') }, ...UNITS.flatMap((u) => [0, -1].map((o) => ({ id: `${u}:${o}`, label: t('reports.relative_period', { unit: u, offset: o < 0 ? 'previous' : 'current' }) })))]}
      />
      {activeTeams.length ? <Choice label={t('dashboards.filter_team')} value={value.team_id ?? NONE} onChange={(k) => set({ team_id: k === NONE ? null : k })} options={[{ id: NONE, label: t('dashboards.filter_any') }, ...activeTeams.map((x) => ({ id: x.id, label: x.name }))]} /> : null}
      <Choice
        label={t('dashboards.filter_owner')}
        value={value.owner ?? NONE}
        onChange={(k) => set({ owner: k === NONE ? null : k })}
        options={[{ id: NONE, label: t('dashboards.filter_any') }, { id: 'current_user', label: t('dashboards.filter_me') }, ...users.users.map((u) => ({ id: u.id, label: u.display_name }))]}
      />
      {activeEntities.length > 1 ? <Choice label={t('dashboards.filter_entity')} value={value.legal_entity_id ?? NONE} onChange={(k) => set({ legal_entity_id: k === NONE ? null : k })} options={[{ id: NONE, label: t('dashboards.filter_any') }, ...activeEntities.map((e) => ({ id: e.id, label: e.name }))]} /> : null}
      <Choice
        label={t('dashboards.filter_record_kind')}
        value={kind ?? NONE}
        onChange={(k) => {
          setKind(k === NONE ? null : (k as PickableRef))
          set({ record: null })
        }}
        options={[{ id: NONE, label: t('dashboards.filter_any') }, ...KINDS.map((k) => ({ id: k, label: t(`reports.entity.${k}`) }))]}
      />
      {kind ? <RecordPicker key={kind} kind={kind} label={t('dashboards.filter_record', { kind })} value={value.record?.kind === kind ? value.record.id : null} onChange={(id) => set({ record: id ? { kind, id } : null })} className={styles.wide} /> : null}
    </div>
  )
}
