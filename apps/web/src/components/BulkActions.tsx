import { useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button, Dialog, Form, Heading, Modal, ModalOverlay } from 'react-aria-components'
import { useApi } from '../api/ApiContext'
import { ApiError } from '../api/client'
import { useSession } from '../app/Session'
import { useT } from '../i18n/I18n'
import { OwnerField } from './fields'
import { useBulkSelection } from './BulkSelect'
import { downloadCsv, toCsv } from './csv'
import ui from './ui.module.css'
import { SubmitButton } from './SubmitButton'

export type BulkItem = { id: string; version: number; label: string }

type BulkOptions<T> = {
  items: T[]
  // Cesta API záznamů, změna vlastníka jde na PATCH {path}/{id}.
  path: string
  invalidate: unknown[][]
  canWrite: boolean
  label(item: T): string
  csv: { filename: string; header: string[]; row(item: T): string[] }
}

// Hromadné akce pohledu (UX 5). Vrací lištu akcí a vlastnosti tabulky pro výběr řádků.
export function useBulkActions<T extends { id: string; version?: number }>(
  o: BulkOptions<T>,
): {
  toolbar: ReactNode
  tableProps: {
    selectionMode: 'multiple'
    selectedKeys: ReturnType<typeof useBulkSelection>['selected']
    onSelectionChange: ReturnType<typeof useBulkSelection>['setSelected']
  }
} {
  const bulk = useBulkSelection(o.items)
  const [owner, setOwner] = useState(false)
  const toolbar = (
    <>
      <BulkBar
        count={bulk.chosen.length}
        canWrite={o.canWrite}
        onOwner={() => setOwner(true)}
        onExport={() => downloadCsv(o.csv.filename, toCsv(o.csv.header, bulk.chosen.map(o.csv.row)))}
        onClear={bulk.clear}
      />
      {owner ? (
        <BulkOwnerDialog
          items={bulk.chosen.map((r) => ({ id: r.id, version: r.version ?? 1, label: o.label(r) }))}
          path={o.path}
          invalidate={o.invalidate}
          onClose={(done) => {
            setOwner(false)
            if (done) bulk.clear()
          }}
        />
      ) : null}
    </>
  )
  return { toolbar, tableProps: { selectionMode: 'multiple', selectedKeys: bulk.selected, onSelectionChange: bulk.setSelected } }
}

// Lišta hromadných akcí pohledu (UX 5): změna vlastníka vybraných záznamů a export do CSV.
// Hromadná změna fáze v F1 není, protože každý přechod kontroluje brány.
function BulkBar({
  count,
  canWrite,
  onOwner,
  onExport,
  onClear,
}: {
  count: number
  canWrite: boolean
  onOwner(): void
  onExport(): void
  onClear(): void
}) {
  const t = useT()
  if (!count) return null
  return (
    <div className={ui.toolbar} role="toolbar" aria-label={t('bulk.toolbar')}>
      <span>{t('bulk.selected', { count })}</span>
      <div className={ui.rowActions}>
        {canWrite ? (
          <Button className={ui.button} onPress={onOwner}>
            {t('bulk.owner')}
          </Button>
        ) : null}
        <Button className={ui.button} onPress={onExport}>
          {t('bulk.export')}
        </Button>
        <Button className={ui.button} onPress={onClear}>
          {t('bulk.clear')}
        </Button>
      </div>
    </div>
  )
}

type Failure = { label: string; message: string }

// Změna vlastníka po jednom záznamu s jeho verzí v If-Match. Odmítnuté záznamy se vypíšou s důvodem, ostatní se změní.
function BulkOwnerDialog({
  items,
  path,
  invalidate,
  onClose,
}: {
  items: BulkItem[]
  path: string
  invalidate: unknown[][]
  onClose(done: boolean): void
}) {
  const t = useT()
  const api = useApi()
  const { user } = useSession()
  const queryClient = useQueryClient()
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<{ ok: number; failed: Failure[] } | null>(null)
  const run = async (owner: string) => {
    setRunning(true)
    let ok = 0
    const failed: Failure[] = []
    for (const item of items) {
      try {
        await api.patch(`${path}/${item.id}`, { owner_id: owner }, { ifMatch: item.version })
        ok += 1
      } catch (e) {
        // 412 hlásí stejně jako formulář záznamu (ConflictAlert), titulek API o If-Match uživateli nic neřekne.
        const message = !(e instanceof ApiError) ? t('error.generic') : e.status === 412 ? t('error.conflict') : (e.problem.detail ?? e.problem.title)
        failed.push({ label: item.label, message })
      }
    }
    for (const key of invalidate) await queryClient.invalidateQueries({ queryKey: key })
    setRunning(false)
    setResult({ ok, failed })
  }
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && !running && onClose(!!result)} isDismissable={!running}>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('bulk.owner_title', { count: items.length })}</Heading>
          {result ? (
            <div role="status">
              <p>{t('bulk.owner_done', { count: result.ok })}</p>
              {result.failed.length ? (
                <>
                  <p>{t('bulk.owner_failed', { count: result.failed.length })}</p>
                  <ul>
                    {result.failed.map((f) => (
                      <li key={f.label}>
                        {f.label}: {f.message}
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
              <div className={ui.actions}>
                <Button className={`${ui.button} ${ui.primary}`} onPress={() => onClose(true)}>
                  {t('common.close')}
                </Button>
              </div>
            </div>
          ) : (
            <Form
              onSubmit={(e) => {
                e.preventDefault()
                void run(String(new FormData(e.currentTarget).get('owner_id')))
              }}
            >
              <OwnerField defaultOwner={user.id} />
              <p className={ui.hint}>{t('bulk.owner_hint')}</p>
              <div className={ui.actions}>
                <Button className={ui.button} slot="close" isDisabled={running}>
                  {t('common.cancel')}
                </Button>
                <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={running}>
                  {running ? t('bulk.running') : t('bulk.owner_submit')}
                </SubmitButton>
              </div>
            </Form>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
