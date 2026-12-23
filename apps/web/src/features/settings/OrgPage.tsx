import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Checkbox, Column, Dialog, FieldError, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { OrgAssignment, OrgAssignmentCreate, OrgAssignmentUpdate, Page, Team, TeamWrite, User } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { today } from '../deals/stages'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const NONE = 'none'
const useTeams = () => {
  const api = useApi()
  return useQuery({ queryKey: ['teams'], queryFn: () => api.get<{ items: Team[] }>('/v1/org/teams', { include_archived: true }) })
}

// Organizace (UX 12, ADR-58, ADR-70): týmy a organizační přiřazení s platností od a do. Na hierarchii stojí rozsah dat
// manažera a schvalovatelé slev. Překryv intervalů a cyklus v hierarchii kontroluje API.
export function OrgPage() {
  const t = useT()
  return (
    <section aria-labelledby="org-title">
      <h2 id="org-title">{t('settings.org')}</h2>
      <Teams />
      <People />
    </section>
  )
}

function Teams() {
  const t = useT()
  const teams = useTeams()
  const [edited, setEdited] = useState<Team | 'new' | null>(null)
  const items = teams.data?.items ?? []
  return (
    <section aria-labelledby="teams-title">
      <div className={ui.toolbar}>
        <h3 id="teams-title">{t('org.teams')}</h3>
        <Button className={ui.button} onPress={() => setEdited('new')}>
          {t('org.team_create')}
        </Button>
      </div>
      {teams.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : teams.error ? (
        <ProblemAlert error={teams.error} />
      ) : !items.length ? (
        <EmptyState text={t('org.teams_empty')} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="teams-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('pipelines.field_name')}</Column>
              <Column>{t('common.status')}</Column>
              <Column>{t('attachments.field_actions')}</Column>
            </TableHeader>
            <TableBody items={items}>
              {(team) => (
                <Row id={team.id}>
                  <Cell>{team.name}</Cell>
                  <Cell>{team.status === 'archived' ? t('org.archived') : t('reason_codes.active')}</Cell>
                  <Cell>
                    <Button className={ui.button} onPress={() => setEdited(team)} aria-label={t('org.team_edit_named', { name: team.name })}>
                      {t('common.edit')}
                    </Button>
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {edited ? <TeamDialog team={edited === 'new' ? null : edited} onClose={() => setEdited(null)} /> : null}
    </section>
  )
}

function TeamDialog({ team, onClose }: { team: Team | null; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const [archived, setArchived] = useState(team?.status === 'archived')
  const key = useRef(crypto.randomUUID())
  const save = useMutation({
    mutationFn: (body: TeamWrite) => (team ? api.put<Team>(`/v1/org/teams/${team.id}`, body, { ifMatch: team.version }) : api.post<Team>('/v1/org/teams', body, { idempotencyKey: key.current })),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['teams'] })
      onClose()
    },
  })
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{team ? t('org.team_edit') : t('org.team_create')}</Heading>
          <Form
            onSubmit={(e) => {
              e.preventDefault()
              const name = String(new FormData(e.currentTarget).get('name')).trim()
              save.mutate({ name, status: archived ? 'archived' : 'active' })
            }}
          >
            <ProblemAlert error={save.error} listErrors />
            <TextField name="name" isRequired maxLength={200} defaultValue={team?.name ?? ''} className={ui.field} autoFocus>
              <Label>{t('pipelines.field_name')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            {team ? (
              <>
                <Checkbox isSelected={archived} onChange={setArchived} className={ui.checkbox}>
                  {t('org.archived')}
                </Checkbox>
                <p className={ui.hint}>{t('org.archive_hint')}</p>
              </>
            ) : null}
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending}>
                {t('common.save')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

function People() {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { users, nameOf } = useUsers()
  const teams = useTeams()
  const day = today(i18n.timeZone)
  const current = useQuery({ queryKey: ['org-assignments', 'at', day], queryFn: () => api.get<Page<OrgAssignment>>('/v1/org/assignments', { at: day, limit: 200 }) })
  const [assigning, setAssigning] = useState<User | null>(null)
  const [history, setHistory] = useState<User | null>(null)
  const byUser = new Map((current.data?.items ?? []).map((a) => [a.user_id, a]))
  const teamName = (id: string | null | undefined) => (id ? (teams.data?.items.find((x) => x.id === id)?.name ?? '') : '—')
  return (
    <section aria-labelledby="people-title">
      <h3 id="people-title">{t('org.people')}</h3>
      {current.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : current.error ? (
        <ProblemAlert error={current.error} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="people-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('org.user')}</Column>
              <Column>{t('org.team')}</Column>
              <Column>{t('org.manager')}</Column>
              <Column>{t('org.since')}</Column>
              <Column>{t('attachments.field_actions')}</Column>
            </TableHeader>
            <TableBody items={users} dependencies={[current.data, teams.data]}>
              {(u) => {
                const a = byUser.get(u.id)
                return (
                  <Row id={u.id}>
                    <Cell>{u.display_name}</Cell>
                    <Cell>{a ? teamName(a.team_id) : '—'}</Cell>
                    <Cell>{a?.manager_id ? nameOf(a.manager_id) : '—'}</Cell>
                    <Cell>{a ? i18n.date(a.valid_from) : '—'}</Cell>
                    <Cell>
                      <div className={ui.rowActions}>
                        <Button className={ui.button} onPress={() => setAssigning(u)} aria-label={t('org.assign_named', { name: u.display_name })}>
                          {t('org.assign')}
                        </Button>
                        <Button className={ui.button} onPress={() => setHistory(u)} aria-label={t('org.history_named', { name: u.display_name })}>
                          {t('record.tab_history')}
                        </Button>
                      </div>
                    </Cell>
                  </Row>
                )
              }}
            </TableBody>
          </Table>
        </div>
      )}
      {assigning ? <AssignDialog user={assigning} current={byUser.get(assigning.id)} onClose={() => setAssigning(null)} /> : null}
      {history ? <HistoryDialog user={history} onClose={() => setHistory(null)} /> : null}
    </section>
  )
}

// Nové přiřazení od data. Předchozí se uzavře ke dni před ním. Zpětné datum vyžaduje důvod (OrgAssignmentCreate).
function AssignDialog({ user, current, onClose }: { user: User; current?: OrgAssignment; onClose(): void }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const queryClient = useQueryClient()
  const { users } = useUsers()
  const teams = useTeams()
  const day = today(i18n.timeZone)
  const [team, setTeam] = useState(current?.team_id ?? NONE)
  const [manager, setManager] = useState(current?.manager_id ?? NONE)
  const [from, setFrom] = useState(day)
  const key = useRef(crypto.randomUUID())
  const save = useMutation({
    mutationFn: (body: OrgAssignmentCreate) => api.post<OrgAssignment>('/v1/org/assignments', body, { idempotencyKey: key.current }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['org-assignments'] })
      onClose()
    },
  })
  const past = from < day
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('org.assign_title', { name: user.display_name })}</Heading>
          <Form
            onSubmit={(e) => {
              e.preventDefault()
              const reason = String(new FormData(e.currentTarget).get('reason') ?? '').trim()
              save.mutate({ user_id: user.id, team_id: team === NONE ? null : team, manager_id: manager === NONE ? null : manager, valid_from: from, ...(reason ? { reason } : {}) })
            }}
          >
            <ProblemAlert error={save.error} listErrors />
            <Select selectedKey={team} onSelectionChange={(k) => setTeam(String(k))} className={ui.field}>
              <Label>{t('org.team')}</Label>
              <Button>
                <SelectValue />
              </Button>
              <Popover className={ui.popover}>
                <ListBox className={ui.listBox}>
                  <ListBoxItem id={NONE} className={ui.option}>
                    {t('org.no_team')}
                  </ListBoxItem>
                  {(teams.data?.items ?? [])
                    .filter((x) => x.status === 'active')
                    .map((x) => (
                      <ListBoxItem key={x.id} id={x.id} className={ui.option}>
                        {x.name}
                      </ListBoxItem>
                    ))}
                </ListBox>
              </Popover>
            </Select>
            <Select selectedKey={manager} onSelectionChange={(k) => setManager(String(k))} className={ui.field}>
              <Label>{t('org.manager')}</Label>
              <Button>
                <SelectValue />
              </Button>
              <Popover className={ui.popover}>
                <ListBox className={ui.listBox}>
                  <ListBoxItem id={NONE} className={ui.option}>
                    {t('org.no_manager')}
                  </ListBoxItem>
                  {users
                    .filter((u) => u.id !== user.id)
                    .map((u) => (
                      <ListBoxItem key={u.id} id={u.id} className={ui.option}>
                        {u.display_name}
                      </ListBoxItem>
                    ))}
                </ListBox>
              </Popover>
            </Select>
            <TextField type="date" value={from} onChange={setFrom} isRequired className={ui.field}>
              <Label>{t('org.valid_from')}</Label>
              <Input />
            </TextField>
            <TextField name="reason" isRequired={past} maxLength={500} className={ui.field}>
              <Label>{t('settings.reason')}</Label>
              <TextArea rows={2} />
              <span className={ui.hint}>{past ? t('org.past_hint') : t('settings.reason_hint')}</span>
              <FieldError className={ui.fieldError} />
            </TextField>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending}>
                {t('common.save')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

// Časová osa přiřazení uživatele s ukončením platného přiřazení (ADR-70). Důvod je vždy povinný.
function HistoryDialog({ user, onClose }: { user: User; onClose(): void }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const queryClient = useQueryClient()
  const { nameOf } = useUsers()
  const teams = useTeams()
  const list = useQuery({ queryKey: ['org-assignments', 'user', user.id], queryFn: () => api.get<Page<OrgAssignment>>('/v1/org/assignments', { user_id: user.id, limit: 100 }) })
  const [ending, setEnding] = useState<OrgAssignment | null>(null)
  const end = useMutation({
    mutationFn: ({ a, body }: { a: OrgAssignment; body: OrgAssignmentUpdate }) => api.patch<OrgAssignment>(`/v1/org/assignments/${a.id}`, body, { ifMatch: a.version ?? 1 }),
    onSuccess: async () => {
      setEnding(null)
      await queryClient.invalidateQueries({ queryKey: ['org-assignments'] })
    },
  })
  const items = [...(list.data?.items ?? [])].sort((a, b) => b.valid_from.localeCompare(a.valid_from))
  const teamName = (id: string | null | undefined) => (id ? (teams.data?.items.find((x) => x.id === id)?.name ?? '') : t('org.no_team'))
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('org.history_title', { name: user.display_name })}</Heading>
          <ProblemAlert error={list.error ?? end.error} listErrors />
          {list.isPending ? (
            <Skeleton label={t('common.loading')} />
          ) : !items.length ? (
            <EmptyState text={t('org.history_empty')} />
          ) : (
            <ol className={styles.stages}>
              {items.map((a) => (
                <li key={a.id} className={styles.pending}>
                  <strong>{a.valid_to ? t('org.interval', { from: i18n.date(a.valid_from), to: i18n.date(a.valid_to) }) : t('org.interval_open', { from: i18n.date(a.valid_from) })}</strong>
                  <p>
                    {teamName(a.team_id)} · {a.manager_id ? t('org.manager_value', { name: nameOf(a.manager_id) }) : t('org.no_manager')}
                  </p>
                  {a.reason ? <p className={ui.hint}>{a.reason}</p> : null}
                  {!a.valid_to && ending?.id !== a.id ? (
                    <Button className={ui.button} onPress={() => setEnding(a)}>
                      {t('org.end')}
                    </Button>
                  ) : null}
                  {ending?.id === a.id ? (
                    <Form
                      onSubmit={(e) => {
                        e.preventDefault()
                        const data = new FormData(e.currentTarget)
                        end.mutate({ a, body: { valid_to: String(data.get('valid_to')), reason: String(data.get('reason')).trim() } })
                      }}
                    >
                      <TextField name="valid_to" type="date" isRequired defaultValue={today(i18n.timeZone)} className={ui.field}>
                        <Label>{t('org.valid_to')}</Label>
                        <Input />
                      </TextField>
                      <TextField name="reason" isRequired maxLength={500} className={ui.field}>
                        <Label>{t('settings.reason')}</Label>
                        <TextArea rows={2} />
                        <FieldError className={ui.fieldError} />
                      </TextField>
                      <div className={ui.rowActions}>
                        <Button className={ui.button} onPress={() => setEnding(null)}>
                          {t('common.cancel')}
                        </Button>
                        <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={end.isPending}>
                          {t('org.end')}
                        </SubmitButton>
                      </div>
                    </Form>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
          <div className={ui.actions}>
            <Button className={ui.button} slot="close">
              {t('common.close')}
            </Button>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
