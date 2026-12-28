import { useRef } from 'react'
import { useNavigate } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Dialog, DialogTrigger, Heading, Popover } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { useUsers } from '../../api/hooks'
import { useSession } from '../../app/Session'
import type { Notification, Page } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import styles from './Notifications.module.css'
import ui from '../../components/ui.module.css'

type Inbox = Page<Notification> & { unread_count: number }

// Odkaz upozornění na záznam, kterého se týká (UX 10). Přístup k záznamu ověří až jeho stránka.
export function notificationHref(n: Notification): string {
  switch (n.entity_type) {
    case 'process':
      return `/processes/${n.entity_id}`
    case 'deal':
      return `/deals/${n.entity_id}`
    case 'erasure_request':
      return '/settings/privacy'
    // Nový držitel citlivého oprávnění (ADR-165). Audit jeho změn ukáže, co a kdo přidělil. Přístup ověří stránka auditu.
    case 'user':
      return `/settings/audit?${new URLSearchParams({ entity_type: 'user', entity_id: n.entity_id, action: 'user.sensitive_access_changed' })}`
    // Automaticky pozastavený odběr webhooků (ADR-218). Detail odběru ověří oprávnění crm:integrations:manage.
    case 'webhook_subscription':
      return `/settings/integrations/subscriptions/${n.entity_id}`
    default:
      return '/settings/roles'
  }
}

// Zvonek v liště (UX 10, ADR-122). Počet nepřečtených se zjišťuje jednou za minutu, otevření upozornění ho označí jako přečtené.
export function NotificationBell() {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const navigate = useNavigate()
  const { can } = useSession()
  const queryClient = useQueryClient()
  const inbox = useQuery({ queryKey: ['notifications'], queryFn: () => api.get<Inbox>('/v1/notifications', { limit: 20 }), refetchInterval: 60_000 })
  // Jméno uživatele z upozornění se doplní jen podle oprávnění čtenáře k seznamu uživatelů, upozornění nese jen id (ADR-165).
  const { nameOf } = useUsers(can('crm:users:read') && (inbox.data?.items ?? []).some((n) => n.entity_type === 'user'))
  const keyRef = useRef(crypto.randomUUID())
  const done = async () => {
    keyRef.current = crypto.randomUUID()
    await queryClient.invalidateQueries({ queryKey: ['notifications'] })
  }
  const read = useMutation({ mutationFn: (n: Notification) => api.post<Notification>(`/v1/notifications/${n.id}/read`, {}, { idempotencyKey: keyRef.current }), onSuccess: done })
  const readAll = useMutation({ mutationFn: () => api.post<{ updated: number }>('/v1/notifications/read-all', {}, { idempotencyKey: keyRef.current }), onSuccess: done })
  const unread = inbox.data?.unread_count ?? 0
  const items = inbox.data?.items ?? []
  return (
    <DialogTrigger>
      <Button className={styles.bell} aria-label={t('notifications.bell', { count: unread })}>
        <span aria-hidden="true">🔔</span>
        {unread ? (
          <span className={styles.badge} aria-hidden="true">
            {unread > 99 ? '99+' : unread}
          </span>
        ) : null}
      </Button>
      <Popover className={styles.popover} placement="bottom end">
        <Dialog className={styles.dialog} aria-labelledby="notifications-title">
          {({ close }) => (
            <>
              <div className={ui.toolbar}>
                <Heading slot="title" id="notifications-title">
                  {t('notifications.title')}
                </Heading>
                {unread ? (
                  <Button className={ui.button} isDisabled={readAll.isPending} onPress={() => readAll.mutate()}>
                    {t('notifications.read_all')}
                  </Button>
                ) : null}
              </div>
              <ProblemAlert error={inbox.error ?? read.error ?? readAll.error} />
              {!items.length ? (
                <p className={ui.hint}>{t('notifications.empty')}</p>
              ) : (
                <ul className={styles.list}>
                  {items.map((n) => (
                    <li key={n.id}>
                      <Button
                        className={`${styles.item} ${n.read_at ? '' : styles.unread}`}
                        onPress={() => {
                          if (!n.read_at) read.mutate(n)
                          close()
                          void navigate(notificationHref(n))
                        }}
                      >
                        <span>{t('notifications.text', { kind: n.kind, process_type: n.details.process_type ?? 'other', level: n.details.level ?? 0, role: n.details.role ? t('roles.role', { role: n.details.role }) : '', named: n.entity_type === 'user' && nameOf(n.entity_id) ? 'yes' : 'no', user: n.entity_type === 'user' ? nameOf(n.entity_id) : '' })}</span>
                        <span className={ui.hint}>
                          {i18n.dateTime(n.created_at)}
                          {n.read_at ? '' : ` · ${t('notifications.new')}`}
                        </span>
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </Dialog>
      </Popover>
    </DialogTrigger>
  )
}
