import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Checkbox, Column, Dialog, FieldError, Form, Heading, Input, Label, Modal, ModalOverlay, Row, Tab, TabList, TabPanel, Table, TableBody, TableHeader, Tabs, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { ReasonCode, ReasonCodeCreate, ReasonCodeUpdate } from '../../api/types'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { Changed } from './ChangedCell'
import ui from '../../components/ui.module.css'
import record from '../../components/record.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const LISTS = ['lead_disqualification', 'deal_loss'] as const
type List = (typeof LISTS)[number]

// Číselníky důvodů (UX 12, ADR-47). Kód je neměnný a položka se nemaže, jen deaktivuje, aby historie zůstala čitelná.
export function ReasonCodesPage() {
  const t = useT()
  return (
    <section aria-labelledby="reason-codes-title">
      <h2 id="reason-codes-title">{t('settings.reason_codes')}</h2>
      <Tabs className={record.tabs}>
        <TabList aria-label={t('settings.reason_codes')} className={record.tabList}>
          {LISTS.map((l) => (
            <Tab key={l} id={l} className={record.tab}>
              {t('reason_codes.list', { list: l })}
            </Tab>
          ))}
        </TabList>
        {LISTS.map((l) => (
          <TabPanel key={l} id={l} className={record.panel}>
            <CodeList list={l} />
          </TabPanel>
        ))}
      </Tabs>
    </section>
  )
}

function CodeList({ list }: { list: List }) {
  const t = useT()
  const { locale } = useI18n()
  const api = useApi()
  const codes = useQuery({ queryKey: ['reason-codes', list, 'all'], queryFn: () => api.get<{ items: ReasonCode[] }>('/v1/settings/reason-codes', { list, include_inactive: true }) })
  const [edited, setEdited] = useState<ReasonCode | 'new' | null>(null)
  const items = [...(codes.data?.items ?? [])].sort((a, b) => a.order - b.order)
  return (
    <>
      <div className={ui.toolbar}>
        <span />
        <Button className={ui.button} onPress={() => setEdited('new')}>
          {t('reason_codes.create')}
        </Button>
      </div>
      {codes.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : codes.error ? (
        <ProblemAlert error={codes.error} />
      ) : !items.length ? (
        <EmptyState text={t('reason_codes.empty')} />
      ) : (
        <Table aria-label={t('reason_codes.list', { list })} className={ui.table}>
          <TableHeader>
            <Column isRowHeader>{t('reason_codes.field_label')}</Column>
            <Column>{t('reason_codes.field_code')}</Column>
            <Column>{t('reason_codes.field_order')}</Column>
            <Column>{t('common.status')}</Column>
            <Column>{t('mail.changed')}</Column>
            <Column>{t('attachments.field_actions')}</Column>
          </TableHeader>
          <TableBody items={items} dependencies={[locale]}>
            {(c) => (
              <Row id={c.code}>
                <Cell>{localized(c.label, c.label_translations, locale)}</Cell>
                <Cell>
                  <code>{c.code}</code>
                </Cell>
                <Cell>{c.order}</Cell>
                <Cell>{c.active ? t('reason_codes.active') : t('reason_codes.inactive')}</Cell>
                <Cell>
                  <Changed by={c.changed_by} at={c.changed_at} />
                </Cell>
                <Cell>
                  <Button className={ui.button} onPress={() => setEdited(c)} aria-label={t('reason_codes.edit_named', { name: c.label })}>
                    {t('common.edit')}
                  </Button>
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      )}
      {edited ? <CodeDialog list={list} code={edited === 'new' ? null : edited} onClose={() => setEdited(null)} /> : null}
    </>
  )
}

function CodeDialog({ list, code, onClose }: { list: List; code: ReasonCode | null; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const [active, setActive] = useState(code?.active ?? true)
  const idempotencyKey = useRef(crypto.randomUUID())
  const save = useMutation({
    mutationFn: (body: ReasonCodeCreate | ReasonCodeUpdate) =>
      code
        ? api.patch<ReasonCode>(`/v1/settings/reason-codes/${list}/${code.code}`, body, { ifMatch: code.version ?? 1 })
        : api.post<ReasonCode>('/v1/settings/reason-codes', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async () => {
      idempotencyKey.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['reason-codes'] })
      onClose()
    },
  })
  const fieldErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{code ? t('reason_codes.edit_title') : t('reason_codes.create_title')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              const label = String(data.get('label')).trim()
              const order = Number(data.get('order') || 0)
              if (code) {
                const changes: ReasonCodeUpdate = {}
                if (label !== code.label) changes.label = label
                if (order !== code.order) changes.order = order
                if (active !== code.active) changes.active = active
                if (!Object.keys(changes).length) return onClose()
                save.mutate(changes)
              } else {
                save.mutate({ list, code: String(data.get('code')).trim(), label, order, active })
              }
            }}
          >
            {save.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={save.error} /> : null}
            {code ? (
              <p className={ui.hint}>{t('reason_codes.code_value', { code: code.code })}</p>
            ) : (
              <TextField name="code" isRequired className={ui.field} validate={(v) => (/^[a-z][a-z0-9_]{1,49}$/.test(v) ? null : t('reason_codes.code_invalid'))} autoFocus>
                <Label>{t('reason_codes.field_code')}</Label>
                <Input />
                <span className={ui.hint}>{t('reason_codes.code_hint')}</span>
                <FieldError className={ui.fieldError} />
              </TextField>
            )}
            <TextField name="label" isRequired maxLength={100} defaultValue={code?.label ?? ''} className={ui.field}>
              <Label>{t('reason_codes.field_label')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            <TextField name="order" defaultValue={String(code?.order ?? 0)} className={ui.field} validate={(v) => (/^-?\d+$/.test(v) ? null : t('reason_codes.order_invalid'))}>
              <Label>{t('reason_codes.field_order')}</Label>
              <Input inputMode="numeric" />
              <FieldError className={ui.fieldError} />
            </TextField>
            <Checkbox isSelected={active} onChange={setActive} className={ui.checkbox}>
              {t('reason_codes.active')}
            </Checkbox>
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
