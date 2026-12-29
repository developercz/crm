import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Checkbox, Form, Label, TextArea, TextField, FieldError } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { ApprovalDecision, RolePermissionChange, RolePermissions } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { ROLE_PERMISSIONS as PERMISSIONS } from '../../api/catalog'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { ConflictAlert } from '../../components/ConflictAlert'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

type Role = RolePermissions['role']
const ROLES: Role[] = ['admin', 'manager', 'sales', 'service', 'readonly', 'bi', 'legal']
const permKey = (name: string) => `permissions.${name.replace('crm:', '').replace(':', '.')}`

// Role a oprávnění (UX 12, ADR-56, ADR-78, ADR-90). Matice rolí a oprávnění, citlivá oprávnění mají štítek.
// Změna citlivých oprávnění vytvoří žádost ke schválení druhou osobou, necitlivá část platí hned. Čekající žádosti jsou nahoře.
export function RolesPage() {
  const t = useT()
  const api = useApi()
  const roles = useQuery({ queryKey: ['roles'], queryFn: () => api.get<{ items: RolePermissions[] }>('/v1/settings/roles') })
  const changes = useQuery({ queryKey: ['role-changes', 'pending'], queryFn: () => api.get<{ items: RolePermissionChange[] }>('/v1/settings/role-changes', { status: 'pending' }) })
  const [editing, setEditing] = useState<Role | null>(null)
  if (roles.isPending) return <Skeleton lines={8} label={t('common.loading')} />
  if (roles.error) return <ProblemAlert error={roles.error} />
  const byRole = new Map(roles.data.items.map((r) => [r.role, r]))
  return (
    <section aria-labelledby="roles-title">
      <h2 id="roles-title">{t('settings.roles')}</h2>
      <p className={ui.hint}>{t('roles.intro')}</p>
      {(changes.data?.items ?? []).map((c) => (
        <PendingChange key={c.id} change={c} />
      ))}
      {editing ? (
        <RoleEditor role={byRole.get(editing)!} onClose={() => setEditing(null)} />
      ) : (
        <div className={ui.rowActions}>
          {ROLES.map((r) => (
            <Button key={r} className={ui.button} onPress={() => setEditing(r)}>
              {t('roles.edit', { role: r })}
            </Button>
          ))}
        </div>
      )}
      {/* Zaškrtávací pole matice můžou být všechna zakázaná, oblast se proto posouvá klávesnicí sama (WCAG 2.1.1, 1.4.10). */}
      <div className={ui.tableContainer} role="region" aria-label={t('roles.matrix')} tabIndex={0}>
        <table className={`${ui.table} ${styles.matrix}`}>
          <caption className="visually-hidden">{t('roles.matrix')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('roles.permission')}</th>
              {ROLES.map((r) => (
                <th key={r} scope="col">
                  {t('roles.role', { role: r })}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {PERMISSIONS.map((p) => (
              <tr key={p.name}>
                <th scope="row">
                  {t(permKey(p.name))}
                  {p.sensitive ? <span className={styles.sensitive}>{t('roles.sensitive')}</span> : null}
                  <br />
                  <code className={ui.hint}>{p.name}</code>
                </th>
                {ROLES.map((r) => {
                  const has = byRole.get(r)?.permissions.includes(p.name) ?? false
                  return (
                    <td key={r}>
                      <span aria-hidden="true">{has ? '✓' : '·'}</span>
                      <span className="visually-hidden">{has ? t('roles.has') : t('roles.has_not')}</span>
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function RoleEditor({ role, onClose }: { role: RolePermissions; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState(new Set(role.permissions))
  const [requested, setRequested] = useState<RolePermissionChange | null>(null)
  const save = useMutation({
    mutationFn: (reason: string) => api.put<RolePermissions | RolePermissionChange>(`/v1/settings/roles/${role.role}`, { permissions: [...selected], reason }, { ifMatch: role.version }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ['roles'] })
      await queryClient.invalidateQueries({ queryKey: ['role-changes'] })
      // 202 nese žádost o změnu citlivých oprávnění, necitlivá část už platí (ADR-90).
      if ('added' in result) setRequested(result)
      else onClose()
    },
  })
  const conflict = save.error instanceof ApiError && save.error.status === 412
  const sensitiveChange = PERMISSIONS.some((p) => p.sensitive && selected.has(p.name) !== role.permissions.includes(p.name))
  if (requested) {
    return (
      <div role="status" className={styles.pending}>
        <p>{t('roles.requested', { role: role.role })}</p>
        <Button className={ui.button} onPress={onClose}>
          {t('roles.done')}
        </Button>
      </div>
    )
  }
  return (
    <Form
      className={styles.pending}
      validationErrors={save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}}
      onSubmit={(e) => {
        e.preventDefault()
        save.mutate(String(new FormData(e.currentTarget).get('reason')).trim())
      }}
    >
      <h3>{t('roles.edit', { role: role.role })}</h3>
      {conflict ? (
        <ConflictAlert
          onReload={() => {
            save.reset()
            onClose()
            void queryClient.invalidateQueries({ queryKey: ['roles'] })
          }}
        />
      ) : (
        <ProblemAlert error={save.error} listErrors />
      )}
      {role.pending_change_id ? <p className={ui.hint}>{t('roles.pending_exists')}</p> : null}
      <div className={styles.stageFlags}>
        {PERMISSIONS.map((p) => {
          // Roli admin nelze odebrat crm:settings:admin, aby se správa nezablokovala.
          const locked = role.role === 'admin' && p.name === 'crm:settings:admin'
          return (
            <Checkbox
              key={p.name}
              className={ui.checkbox}
              isSelected={selected.has(p.name)}
              isDisabled={locked}
              onChange={(v) =>
                setSelected((s) => {
                  const next = new Set(s)
                  if (v) next.add(p.name)
                  else next.delete(p.name)
                  return next
                })
              }
            >
              {t(permKey(p.name))}
              {p.sensitive ? <span className={styles.sensitive}>{t('roles.sensitive')}</span> : null}
            </Checkbox>
          )
        })}
      </div>
      {sensitiveChange ? <p role="status" className={ui.hint}>{t('roles.sensitive_hint')}</p> : null}
      <TextField name="reason" isRequired maxLength={500} className={ui.field}>
        <Label>{t('settings.reason')}</Label>
        <TextArea rows={2} />
        <FieldError className={ui.fieldError} />
      </TextField>
      <div className={ui.actions}>
        <Button className={ui.button} onPress={onClose}>
          {t('common.cancel')}
        </Button>
        <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending}>
          {t('common.save')}
        </SubmitButton>
      </div>
    </Form>
  )
}

// Čekající žádost o změnu citlivých oprávnění. Schvaluje jiný správce než žadatel, žadatel ji může stáhnout (ADR-78, ADR-90).
function PendingChange({ change }: { change: RolePermissionChange }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { user } = useSession()
  const { nameOf } = useUsers()
  const queryClient = useQueryClient()
  const [rejecting, setRejecting] = useState(false)
  const key = useRef(crypto.randomUUID())
  const act = useMutation({
    mutationFn: (a: { path: 'decision'; body: ApprovalDecision } | { path: 'withdraw'; body: { reason: string } }) =>
      api.post<RolePermissionChange>(`/v1/settings/role-changes/${change.id}/${a.path}`, a.body, { idempotencyKey: key.current, ifMatch: change.version }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['role-changes'] })
      await queryClient.invalidateQueries({ queryKey: ['roles'] })
    },
  })
  const mine = change.requested_by === user.id
  const list = (names: string[]) => i18n.list(names.map((n) => t(permKey(n))))
  return (
    <article className={styles.pending} aria-label={t('roles.pending_title', { role: change.role })}>
      <h3>{t('roles.pending_title', { role: change.role })}</h3>
      {change.added.length ? <p>{t('roles.added', { list: list(change.added) })}</p> : null}
      {change.removed.length ? <p>{t('roles.removed', { list: list(change.removed) })}</p> : null}
      <p className={ui.hint}>
        {t('roles.requested_by', { name: nameOf(change.requested_by), date: i18n.dateTime(change.requested_at) })}
        {change.reason ? ` · ${change.reason}` : ''}
      </p>
      <ProblemAlert error={act.error} />
      {mine ? (
        <Form
          onSubmit={(e) => {
            e.preventDefault()
            act.mutate({ path: 'withdraw', body: { reason: String(new FormData(e.currentTarget).get('reason')).trim() } })
          }}
        >
          <p className={ui.hint}>{t('roles.own_request')}</p>
          <TextField name="reason" isRequired maxLength={500} className={ui.field}>
            <Label>{t('roles.withdraw_reason')}</Label>
            <TextArea rows={1} />
          </TextField>
          <SubmitButton type="submit" className={ui.button} isDisabled={act.isPending}>
            {t('roles.withdraw')}
          </SubmitButton>
        </Form>
      ) : rejecting ? (
        <Form
          onSubmit={(e) => {
            e.preventDefault()
            act.mutate({ path: 'decision', body: { decision: 'reject', comment: String(new FormData(e.currentTarget).get('comment')).trim() } })
          }}
        >
          <TextField name="comment" isRequired maxLength={2000} className={ui.field} autoFocus>
            <Label>{t('processes.field_comment')}</Label>
            <TextArea rows={2} />
          </TextField>
          <div className={ui.rowActions}>
            <Button className={ui.button} onPress={() => setRejecting(false)}>
              {t('common.cancel')}
            </Button>
            <SubmitButton type="submit" className={ui.button} isDisabled={act.isPending}>
              {t('processes.deny')}
            </SubmitButton>
          </div>
        </Form>
      ) : (
        <div className={ui.rowActions}>
          <Button className={`${ui.button} ${ui.primary}`} isDisabled={act.isPending} onPress={() => act.mutate({ path: 'decision', body: { decision: 'approve' } })}>
            {t('processes.approve')}
          </Button>
          <Button className={ui.button} onPress={() => setRejecting(true)}>
            {t('processes.deny')}
          </Button>
        </div>
      )}
    </article>
  )
}
