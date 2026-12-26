import { useRef, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { useLocation } from 'react-router'
import { Button, Dialog, Form, Heading, Label, Modal, ModalOverlay, Radio, RadioGroup } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Dashboard, OwnershipTransfer, Report, ReportCatalog, ReportExportRequest } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { useI18n } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ConflictAlert } from '../../components/ConflictAlert'
import { ProblemAlert } from '../../components/ProblemAlert'
import { SubmitButton } from '../../components/SubmitButton'
import ui from '../../components/ui.module.css'
import { Choice } from './controls'
import { entityOf } from './model'

// Export, odkaz a předání vlastnictví reportu a nástěnky (ADR-193, ADR-194). O oprávnění a rozsahu dat rozhoduje API,
// web jen nenabídne, co by API odmítlo, a vysvětlí, proč.

type Session = { user: { id: string }; can(p: string): boolean }

// Sloupce a seskupení s osobním údajem nebo odkazem na kontakt či lead, jehož popisek je jméno osoby. Stejné pravidlo
// jako personalFields v API.
export function personalColumns(catalog: ReportCatalog | undefined, r: Pick<Report, 'definition'>): string[] {
  const fields = entityOf(catalog, r.definition.entity)?.fields ?? []
  const keys = [...(r.definition.columns ?? []), ...(r.definition.groupings ?? []).map((g) => g.field)]
  return keys.filter((k) => {
    const f = fields.find((x) => x.key === k)
    return !!f && (f.personal || ((f.type === 'ref' || f.type === 'user') && ['contact', 'lead'].includes(f.ref ?? '')))
  })
}

// Kdo smí předat vlastnictví: kdo záznam spravuje, a správce i soukromý záznam neaktivního vlastníka ze seznamu
// neaktivních vlastníků (tam ho vidí jen správce).
export function canTransfer(s: Session, r: Pick<Report, 'visibility' | 'owner_id'>) {
  if (!s.can('crm:reports:write')) return false
  if (r.visibility === 'private') return r.owner_id === s.user.id || s.can('crm:settings:admin')
  if (r.visibility === 'company') return s.can('crm:settings:admin')
  return s.can('crm:settings:admin') || (r.owner_id === s.user.id && s.can('crm:reports:share'))
}

// Prohlížeč čte blob až po kliknutí, v samostatném kroku stahování. Odkaz se proto uvolní až po této době, jinak
// stahování selže nebo dostane obecný název. Soubor nikde jinde v aplikaci nezůstává.
const REVOKE_AFTER_MS = 60_000

// Uložení souboru z odpovědi API pod názvem z hlavičky Content-Disposition.
export function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS)
}

export function ExportDialog({ report, catalog, onClose, onDone }: { report: Report; catalog: ReportCatalog | undefined; onClose(): void; onDone(filename: string): void }) {
  const { t } = useI18n()
  const api = useApi()
  const { can } = useSession()
  const [format, setFormat] = useState<ReportExportRequest['format']>('xlsx')
  const personal = personalColumns(catalog, report)
  const blocked = personal.length > 0 && !can('crm:reports:export_personal')
  const run = useMutation({
    mutationFn: async () => {
      const body: ReportExportRequest = { format }
      const file = await api.download(`/v1/reports/${report.id}/export`, body)
      const filename = file.filename ?? `${report.name}.${format}`
      saveBlob(file.blob, filename)
      return filename
    },
    onSuccess: (filename) => onDone(filename),
  })
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('reports.export_title')}</Heading>
          <Form
            onSubmit={(e) => {
              e.preventDefault()
              run.mutate()
            }}
          >
            <ProblemAlert error={run.error} listErrors />
            <RadioGroup className={ui.field} value={format} onChange={(v) => setFormat(v as ReportExportRequest['format'])}>
              <Label>{t('reports.export_format')}</Label>
              <Radio value="xlsx" className={ui.radio}>
                {t('reports.export_format_option', { format: 'xlsx' })}
              </Radio>
              <Radio value="csv" className={ui.radio}>
                {t('reports.export_format_option', { format: 'csv' })}
              </Radio>
            </RadioGroup>
            <p className={ui.hint}>{t('reports.export_note')}</p>
            {personal.length ? <p className={ui.hint}>{t(blocked ? 'reports.export_personal_blocked' : 'reports.export_personal_note')}</p> : null}
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={blocked || run.isPending}>
                {t('reports.export_action')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

// Odkaz na report nebo nástěnku v rámci CRM. Příjemce uvidí záznam jen podle své viditelnosti a data jen ve svém rozsahu.
export function CopyLinkButton({ onCopied }: { onCopied(ok: boolean): void }) {
  const { t } = useI18n()
  const location = useLocation()
  return (
    <Button
      className={ui.button}
      onPress={() => {
        // Adresa podle routeru i s filtrem v dotazu, například filtr nástěnky.
        const href = `${window.location.origin}${location.pathname}${location.search}`
        navigator.clipboard
          .writeText(href)
          .then(() => onCopied(true))
          .catch(() => onCopied(false))
      }}
    >
      {t('reports.copy_link')}
    </Button>
  )
}

// Předání vlastnictví reportu nebo nástěnky (ADR-194). Nabízí aktivní uživatele s oprávněním upravovat reporty, u záznamu
// týmu člena týmu se sdílením nebo správce. Ověřuje API, které vrátí chybu u pole owner_id.
export function TransferDialog<T extends Report | Dashboard>({ kind, record, onClose, onDone }: { kind: 'report' | 'dashboard'; record: T; onClose(): void; onDone(r: T): void }) {
  const { t } = useI18n()
  const api = useApi()
  const { can } = useSession()
  const users = useUsers(can('crm:users:read'))
  const [owner, setOwner] = useState<string | null>(null)
  const key = useRef(crypto.randomUUID())
  const candidates = users.users.filter((u) => {
    const p = u.permissions ?? []
    if (u.id === record.owner_id || !p.includes('crm:reports:write')) return false
    if (record.visibility !== 'team' || p.includes('crm:settings:admin')) return true
    return p.includes('crm:reports:share') && u.team_id === record.team_id
  })
  const path = kind === 'report' ? `/v1/reports/${record.id}/transfer` : `/v1/dashboards/${record.id}/transfer`
  const save = useMutation({
    mutationFn: () => api.post<T>(path, { owner_id: owner! } satisfies OwnershipTransfer, { idempotencyKey: key.current, ifMatch: record.version }),
    onSuccess: (r) => {
      key.current = crypto.randomUUID()
      onDone(r)
    },
  })
  const conflict = save.error instanceof ApiError && save.error.status === 412
  const fieldErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('reports.transfer_title', { kind })}</Heading>
          <Form
            onSubmit={(e) => {
              e.preventDefault()
              if (owner) save.mutate()
            }}
          >
            {conflict ? <ConflictAlert onReload={onClose} /> : <ProblemAlert error={save.error} />}
            <Choice label={t('reports.transfer_owner')} value={owner} onChange={setOwner} options={candidates.map((u) => ({ id: u.id, label: u.display_name }))} error={fieldErrors.owner_id ?? null} placeholder={t('reports.transfer_pick')} />
            <p className={ui.hint}>{t('reports.transfer_note', { kind, visibility: record.visibility })}</p>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={!owner || save.isPending}>
                {t('reports.transfer_action')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
