import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Dialog, FieldError, Form, Heading, Input, Label, Modal, ModalOverlay, Radio, RadioGroup, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Report, ReportCreate, ReportDefinition, ReportUpdate, Team } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { ConflictAlert } from '../../components/ConflictAlert'
import { SubmitButton } from '../../components/SubmitButton'
import { Choice } from './controls'
import ui from '../../components/ui.module.css'

type Visibility = Report['visibility']

// Kdo smí uložený report měnit (ADR-184, ADR-194): soukromý vlastník, report týmu vlastník s crm:reports:share nebo správce,
// report firmy jen správce. Vždy s crm:reports:write. O skutečném oprávnění rozhoduje API, UI jen skryje akce, které by odmítlo.
export function canManage(s: { user: { id: string }; can(p: string): boolean }, r: Report) {
  if (!s.can('crm:reports:write')) return false
  if (r.visibility === 'private') return r.owner_id === s.user.id
  if (r.visibility === 'company') return s.can('crm:settings:admin')
  return s.can('crm:settings:admin') || (r.owner_id === s.user.id && s.can('crm:reports:share'))
}

// Uložení reportu s názvem a viditelností (ADR-184). Nový report volí viditelnost podle oprávnění: soukromý každý
// s crm:reports:write, týmu jen držitel crm:reports:share pro svůj tým (správce pro kterýkoli), firmy jen správce.
// Uložený report viditelnost nemění, změna znamená uložit jako nový. Změna posílá If-Match a konflikt 412 nabídne
// načíst report znovu, nebo přepsat aktuální verzi rozepsanou definicí.
export function SaveReportDialog({ report, definition, asNew, onClose, onSaved, onReload }: { report: Report | null; definition: ReportDefinition; asNew: boolean; onClose(): void; onSaved(r: Report): void; onReload(): void }) {
  const t = useT()
  const api = useApi()
  const session = useSession()
  const { can, user } = session
  const queryClient = useQueryClient()
  const admin = can('crm:settings:admin')
  const share = can('crm:reports:share')
  const creating = asNew || !report
  const [visibility, setVisibility] = useState<Visibility>(creating ? 'private' : report.visibility)
  const teams = useQuery({ queryKey: ['teams', 'active'], enabled: creating && share && can('crm:users:read'), queryFn: () => api.get<{ items: Team[] }>('/v1/org/teams') })
  // Manažer sdílí jen se svým týmem k dnešku, správce s kterýmkoli aktivním týmem.
  const candidates = (teams.data?.items ?? []).filter((x) => x.status === 'active' && (admin || x.id === user.team_id))
  const [teamId, setTeamId] = useState<string | null>(null)
  const team = visibility === 'team' ? (teamId ?? (candidates.find((x) => x.id === user.team_id) ?? candidates[0])?.id ?? null) : null
  const key = useRef(crypto.randomUUID())
  const [values, setValues] = useState({ name: creating && report ? t('reports.copy_name', { name: report.name }) : (report?.name ?? ''), description: report?.description ?? '' })
  const done = async (r: Report) => {
    key.current = crypto.randomUUID()
    queryClient.setQueryData(['reports', 'detail', r.id], r)
    await queryClient.invalidateQueries({ queryKey: ['reports', 'list'] })
    onSaved(r)
  }
  const save = useMutation({
    mutationFn: async (overwrite: boolean) => {
      const name = values.name.trim()
      const description = values.description.trim() || null
      if (creating) {
        const body: ReportCreate = { name, description, visibility, ...(team ? { team_id: team } : {}), definition }
        return api.post<Report>('/v1/reports', body, { idempotencyKey: key.current })
      }
      // Přepsání po konfliktu vezme aktuální verzi a pošle s ní rozepsané hodnoty.
      const version = overwrite ? (await api.get<Report>(`/v1/reports/${report.id}`)).version : report.version
      const body: ReportUpdate = { name, description, definition }
      return api.patch<Report>(`/v1/reports/${report.id}`, body, { ifMatch: version })
    },
    onSuccess: done,
  })
  const conflict = save.error instanceof ApiError && save.error.status === 412
  const fieldErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{creating ? t('reports.save_new_title') : t('reports.save_title')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              save.mutate(false)
            }}
          >
            {conflict ? (
              <ConflictAlert
                onReload={() => {
                  onReload()
                  onClose()
                }}
                onOverwrite={() => save.mutate(true)}
              />
            ) : (
              <ProblemAlert error={save.error} listErrors />
            )}
            <TextField name="name" isRequired maxLength={100} className={ui.field} value={values.name} onChange={(name) => setValues((v) => ({ ...v, name }))} autoFocus>
              <Label>{t('reports.name')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            <TextField name="description" maxLength={500} className={ui.field} value={values.description} onChange={(description) => setValues((v) => ({ ...v, description }))}>
              <Label>{t('reports.description')}</Label>
              <TextArea rows={2} />
              <FieldError className={ui.fieldError} />
            </TextField>
            {creating ? (
              <RadioGroup className={ui.field} value={visibility} onChange={(v) => setVisibility(v as Visibility)}>
                <Label>{t('reports.visibility_label')}</Label>
                <Radio value="private" className={ui.radio}>
                  {t('reports.visibility', { visibility: 'private' })}
                </Radio>
                {share ? (
                  <Radio value="team" className={ui.radio} isDisabled={!candidates.length}>
                    {t('reports.visibility', { visibility: 'team' })}
                  </Radio>
                ) : null}
                {admin ? (
                  <Radio value="company" className={ui.radio}>
                    {t('reports.visibility', { visibility: 'company' })}
                  </Radio>
                ) : null}
                <FieldError className={ui.fieldError}>{fieldErrors.visibility}</FieldError>
              </RadioGroup>
            ) : (
              <p className={ui.hint}>{t('reports.visibility_fixed', { visibility: report.visibility })}</p>
            )}
            {creating && visibility === 'team' ? (
              <Choice label={t('reports.team')} value={team} onChange={setTeamId} options={candidates.map((x) => ({ id: x.id, label: x.name }))} error={fieldErrors.team_id ?? null} isDisabled={!admin} />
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
