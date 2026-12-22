import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  Dialog,
  FieldError,
  Form,
  Header,
  Heading,
  Input,
  Label,
  ListBox,
  ListBoxItem,
  ListBoxSection,
  Modal,
  ModalOverlay,
  Popover,
  Radio,
  RadioGroup,
  Select,
  SelectValue,
  TextField,
} from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { SavedView, SavedViewCreate, Team } from '../../api/types'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

export type Filters = Record<string, string | boolean | number>
export type BuiltinView = { id: string; label: string; filters: Filters }
type Entity = SavedView['entity_type']

const CUSTOM = 'custom'

// Stejné filtry bez ohledu na pořadí klíčů. Podle shody se pozná vybraný pohled, takže odkaz s filtry v URL i uložený pohled ukážou totéž.
// Řazení pohled nerozlišuje, seřazený seznam zůstává ve stejném pohledu. Uložený pohled řazení nese a při výběru ho nastaví (ADR-125).
const same = (a: Filters, b: Filters) => {
  const norm = (f: Filters) =>
    JSON.stringify(
      Object.entries(f)
        .filter(([k]) => k !== 'sort')
        .sort(([x], [y]) => x.localeCompare(y)),
    )
  return norm(a) === norm(b)
}

// Výběr pohledu seznamu (UX 5, ADR-121). Výchozí pohledy definuje obrazovka, uložené jsou soukromé nebo týmu.
// Pohled jen nastaví filtry seznamu, seznam se dál řídí URL.
// Uložený pohled nese i výběr a pořadí sloupců. Výchozí pohled sloupce nemění, aby výběr uživatele zůstal.
export function ViewPicker({
  entity,
  filters,
  builtins,
  onApply,
  columns,
}: {
  entity: Entity
  filters: Filters
  builtins: BuiltinView[]
  onApply(f: Filters): void
  columns?: { ids: string[]; isDefault: boolean; setIds(ids: string[] | null): void }
}) {
  const t = useT()
  const { locale } = useI18n()
  const api = useApi()
  const { user, can, moduleEnabled } = useSession()
  const queryClient = useQueryClient()
  // S vypnutým modulem uložených pohledů zůstanou jen výchozí pohledy a ukládání se nenabízí (ADR-137).
  const viewsEnabled = moduleEnabled('views')
  const views = useQuery({ queryKey: ['views', entity], enabled: viewsEnabled, queryFn: () => api.get<{ items: SavedView[] }>('/v1/views', { entity_type: entity }) })
  const [saving, setSaving] = useState(false)
  const saved = views.data?.items ?? []
  const own = saved.filter((v) => v.visibility === 'private')
  const team = saved.filter((v) => v.visibility === 'team')
  const builtin = builtins.find((b) => same(b.filters, filters))
  const match = saved.find((v) => same(v.filters as Filters, filters))
  const selected = builtin?.id ?? match?.id ?? CUSTOM
  const editable = match && !builtin && (match.visibility === 'private' ? match.created_by === user.id : can('crm:settings:admin'))
  // Vybraný uložený pohled s jiným řazením nebo sloupci jde přepsat aktuálním stavem seznamu (ADR-121, ADR-125).
  const changed =
    editable &&
    (String(match.filters.sort ?? '') !== String(filters.sort ?? '') || (columns !== undefined && (match.columns.length ? match.columns.join() !== columns.ids.join() : !columns.isDefault)))
  const key = useRef(crypto.randomUUID())
  const update = useMutation({
    mutationFn: (v: SavedView) => api.patch<SavedView>(`/v1/views/${v.id}`, { filters, ...(columns ? { columns: columns.ids } : {}) }, { ifMatch: v.version }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['views', entity] }),
  })
  const archive = useMutation({
    mutationFn: (v: SavedView) => api.post<SavedView>(`/v1/views/${v.id}/archive`, {}, { idempotencyKey: key.current, ifMatch: v.version }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['views', entity] })
    },
  })
  const name = (v: SavedView) => localized(v.name, v.name_translations, locale)
  return (
    <div className={`${ui.rowActions} ${ui.alignEnd}`}>
      <Select
        className={ui.field}
        selectedKey={selected}
        onSelectionChange={(k) => {
          const id = String(k)
          const view = saved.find((v) => v.id === id)
          const f = builtins.find((b) => b.id === id)?.filters ?? (view?.filters as Filters | undefined)
          if (f) onApply(f)
          if (view && columns) columns.setIds(view.columns.length ? view.columns : null)
        }}
      >
        <Label>{t('views.picker')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox}>
            {selected === CUSTOM ? (
              <ListBoxItem id={CUSTOM} className={ui.option}>
                {t('views.custom')}
              </ListBoxItem>
            ) : null}
            <ListBoxSection>
              <Header className={ui.hint}>{t('views.builtin')}</Header>
              {builtins.map((b) => (
                <ListBoxItem key={b.id} id={b.id} className={ui.option}>
                  {b.label}
                </ListBoxItem>
              ))}
            </ListBoxSection>
            {own.length ? (
              <ListBoxSection>
                <Header className={ui.hint}>{t('views.own')}</Header>
                {own.map((v) => (
                  <ListBoxItem key={v.id} id={v.id} className={ui.option}>
                    {name(v)}
                  </ListBoxItem>
                ))}
              </ListBoxSection>
            ) : null}
            {team.length ? (
              <ListBoxSection>
                <Header className={ui.hint}>{t('views.team')}</Header>
                {team.map((v) => (
                  <ListBoxItem key={v.id} id={v.id} className={ui.option}>
                    {name(v)}
                  </ListBoxItem>
                ))}
              </ListBoxSection>
            ) : null}
          </ListBox>
        </Popover>
      </Select>
      {/* Uložit jde neuložený filtr i výchozí pohled s vlastními sloupci. */}
      {viewsEnabled && (selected === CUSTOM || (builtin && columns && !columns.isDefault)) ? (
        <Button className={ui.button} onPress={() => setSaving(true)}>
          {t('views.save')}
        </Button>
      ) : null}
      {changed ? (
        <Button className={ui.button} isDisabled={update.isPending} onPress={() => update.mutate(match)} aria-label={t('views.update_named', { name: name(match) })}>
          {t('views.update')}
        </Button>
      ) : null}
      {editable ? (
        <Button className={ui.button} isDisabled={archive.isPending} onPress={() => archive.mutate(match)} aria-label={t('views.archive_named', { name: name(match) })}>
          {t('views.archive')}
        </Button>
      ) : null}
      <ProblemAlert error={update.error ?? archive.error} />
      {saving ? <SaveViewDialog entity={entity} filters={filters} columns={columns?.ids ?? []} onClose={() => setSaving(false)} /> : null}
    </div>
  )
}

function SaveViewDialog({ entity, filters, columns, onClose }: { entity: Entity; filters: Filters; columns: string[]; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const { can } = useSession()
  const queryClient = useQueryClient()
  const admin = can('crm:settings:admin')
  const [visibility, setVisibility] = useState<'private' | 'team'>('private')
  const teams = useQuery({ queryKey: ['teams', 'active'], enabled: admin, queryFn: () => api.get<{ items: Team[] }>('/v1/org/teams') })
  const activeTeams = (teams.data?.items ?? []).filter((x) => x.status === 'active')
  const [teamId, setTeamId] = useState<string | null>(null)
  const key = useRef(crypto.randomUUID())
  const save = useMutation({
    mutationFn: (body: SavedViewCreate) => api.post<SavedView>('/v1/views', body, { idempotencyKey: key.current }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['views', entity] })
      onClose()
    },
  })
  const team = visibility === 'team' ? (teamId ?? activeTeams[0]?.id ?? null) : null
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('views.save_title')}</Heading>
          <Form
            validationErrors={save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}}
            onSubmit={(e) => {
              e.preventDefault()
              const name = String(new FormData(e.currentTarget).get('name')).trim()
              save.mutate({ entity_type: entity, name, visibility, ...(team ? { team_id: team } : {}), filters, columns })
            }}
          >
            <ProblemAlert error={save.error} listErrors />
            <TextField name="name" isRequired maxLength={100} className={ui.field} autoFocus>
              <Label>{t('views.name')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            {admin ? (
              <>
                <RadioGroup className={ui.field} value={visibility} onChange={(v) => setVisibility(v as 'private' | 'team')}>
                  <Label>{t('views.visibility')}</Label>
                  <Radio value="private" className={ui.radio}>
                    {t('views.visibility_private')}
                  </Radio>
                  <Radio value="team" className={ui.radio} isDisabled={!activeTeams.length}>
                    {t('views.visibility_team')}
                  </Radio>
                </RadioGroup>
                {visibility === 'team' ? (
                  <Select className={ui.field} selectedKey={team} onSelectionChange={(k) => setTeamId(String(k))}>
                    <Label>{t('views.team_field')}</Label>
                    <Button>
                      <SelectValue />
                    </Button>
                    <Popover className={ui.popover}>
                      <ListBox className={ui.listBox}>
                        {activeTeams.map((x) => (
                          <ListBoxItem key={x.id} id={x.id} className={ui.option}>
                            {x.name}
                          </ListBoxItem>
                        ))}
                      </ListBox>
                    </Popover>
                  </Select>
                ) : null}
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
