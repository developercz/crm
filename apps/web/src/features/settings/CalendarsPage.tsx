import { useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Checkbox, CheckboxGroup, Column, Dialog, FieldError, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { HolidayRule, LegalEntity, WorkCalendar, WorkCalendarCreate, WorkCalendarDays, WorkCalendarReplace } from '../../api/types'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { ConflictAlert } from '../../components/ConflictAlert'
import { NotFound } from '../../components/NotFound'
import { Changed } from './ChangedCell'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7]
const KINDS: HolidayRule['kind'][] = ['fixed', 'easter', 'nth_weekday', 'date']
const OBSERVED = ['none', 'nearest_weekday', 'next_working_day'] as const
const NONE = 'none'

function useCalendars() {
  const api = useApi()
  return useQuery({ queryKey: ['calendars'], queryFn: () => api.get<{ items: WorkCalendar[] }>('/v1/settings/calendars', { include_archived: true }) })
}

// Názvy dnů a měsíců podle jazyka uživatele přes Intl, 1. 1. 2024 je pondělí.
const weekdayName = (locale: string, d: number) => new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, d)))
const monthName = (locale: string, m: number) => new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, m - 1, 1)))

// Popis pravidla svátku pro tabulku.
function useRuleText() {
  const t = useT()
  const i18n = useI18n()
  return (r: HolidayRule) => {
    if (r.kind === 'fixed') return t('calendars.rule_fixed', { day: r.day ?? 0, month: monthName(i18n.locale, r.month ?? 1) })
    if (r.kind === 'easter') return t('calendars.rule_easter', { offset: r.offset ?? 0 })
    if (r.kind === 'nth_weekday') return t('calendars.rule_nth', { n: r.n === -1 ? 'last' : (r.n ?? 1), weekday: weekdayName(i18n.locale, r.weekday ?? 1), month: monthName(i18n.locale, r.month ?? 1) })
    return r.date ? i18n.date(r.date) : ''
  }
}

// Pracovní kalendáře (UX 12, ADR-178). Kalendář subjektu určuje pracovní dny, svátky a pracovní dobu lhůt.
export function CalendarsPage() {
  const t = useT()
  const { locale } = useI18n()
  const api = useApi()
  const calendars = useCalendars()
  const entities = useQuery({ queryKey: ['legal-entities'], queryFn: () => api.get<{ items: LegalEntity[] }>('/v1/legal-entities') })
  const items = calendars.data?.items ?? []
  const nameOf = (id: string | null) => {
    const c = items.find((x) => x.id === id)
    return c ? localized(c.name, c.name_translations, locale) : ''
  }
  const used = new Set((entities.data?.items ?? []).map((e) => e.calendar_id))
  return (
    <section aria-labelledby="calendars-title">
      <div className={ui.toolbar}>
        <h2 id="calendars-title">{t('settings.calendars')}</h2>
        <Link to="/settings/calendars/new" className={`${ui.button} ${ui.primary}`}>
          {t('calendars.create')}
        </Link>
      </div>
      <p className={ui.hint}>{t('calendars.intro')}</p>
      {calendars.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : calendars.error ? (
        <ProblemAlert error={calendars.error} />
      ) : !items.length ? (
        <EmptyState text={t('calendars.empty')} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="calendars-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('calendars.field_name')}</Column>
              <Column>{t('calendars.field_code')}</Column>
              <Column>{t('calendars.field_extends')}</Column>
              <Column>{t('calendars.field_holidays')}</Column>
              <Column>{t('common.status')}</Column>
              <Column>{t('mail.changed')}</Column>
            </TableHeader>
            <TableBody items={items} dependencies={[locale, entities.data]}>
              {(c) => (
                <Row id={c.id} href={`/settings/calendars/${c.id}`}>
                  <Cell>{localized(c.name, c.name_translations, locale)}</Cell>
                  <Cell>
                    <code>{c.code}</code>
                  </Cell>
                  <Cell>{c.extends_id ? nameOf(c.extends_id) : t('calendars.extends_none')}</Cell>
                  <Cell>{c.holidays.length}</Cell>
                  <Cell>{t('calendars.status', { status: c.status, used: String(used.has(c.id)) })}</Cell>
                  <Cell>
                    <Changed by={c.changed_by} at={c.changed_at} />
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  )
}

export function CalendarEditorPage() {
  const { id } = useParams<{ id: string }>()
  const t = useT()
  const calendars = useCalendars()
  if (calendars.isPending) return <Skeleton lines={6} label={t('common.loading')} />
  if (calendars.error) return <ProblemAlert error={calendars.error} />
  const all = calendars.data.items
  if (id === 'new') return <CalendarEditor all={all} />
  const calendar = all.find((c) => c.id === id)
  return calendar ? <CalendarEditor key={`${calendar.id}-${calendar.version}`} calendar={calendar} all={all} /> : <NotFound />
}

type Draft = { code: string; name: string; country: string; region: string; extends_id: string; weekdays: string[]; work_start: string; work_end: string; holidays: HolidayRule[]; archived: boolean }

const toDraft = (c?: WorkCalendar): Draft => ({
  code: c?.code ?? '',
  name: c?.name ?? '',
  country: c?.country ?? '',
  region: c?.region ?? '',
  extends_id: c?.extends_id ?? NONE,
  weekdays: (c?.weekdays ?? [1, 2, 3, 4, 5]).map(String),
  work_start: c?.work_start ?? '08:00',
  work_end: c?.work_end ?? '17:00',
  holidays: c?.holidays ?? [],
  archived: c?.status === 'archived',
})

function CalendarEditor({ calendar, all }: { calendar?: WorkCalendar; all: WorkCalendar[] }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const ruleText = useRuleText()
  const [draft, setDraft] = useState<Draft>(() => toDraft(calendar))
  const [edited, setEdited] = useState<{ index: number | null; rule: HolidayRule } | null>(null)
  const idempotencyKey = useRef(crypto.randomUUID())
  const set = (change: Partial<Draft>) => setDraft((d) => ({ ...d, ...change }))
  // Rozšířit jde jen aktivní kalendář, který sám nic nerozšiřuje. Rozšiřovaný kalendář nic rozšiřovat nemůže.
  const parents = all.filter((c) => c.id !== calendar?.id && c.status === 'active' && !c.extends_id)
  const isParent = !!calendar && all.some((c) => c.extends_id === calendar.id)
  const save = useMutation({
    mutationFn: () => {
      const fields = {
        name: draft.name.trim(),
        ...(calendar ? { name_translations: calendar.name_translations } : {}),
        country: draft.country.trim() || null,
        region: draft.region.trim() || null,
        extends_id: draft.extends_id === NONE ? null : draft.extends_id,
        weekdays: draft.weekdays.map(Number).sort(),
        work_start: draft.work_start,
        work_end: draft.work_end,
        holidays: draft.holidays,
      }
      return calendar
        ? api.put<WorkCalendar>(`/v1/settings/calendars/${calendar.id}`, { ...fields, status: draft.archived ? 'archived' : 'active' } satisfies WorkCalendarReplace, { ifMatch: calendar.version })
        : api.post<WorkCalendar>('/v1/settings/calendars', { ...fields, code: draft.code.trim() } satisfies WorkCalendarCreate, { idempotencyKey: idempotencyKey.current })
    },
    onSuccess: async (saved) => {
      idempotencyKey.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['calendars'] })
      await queryClient.invalidateQueries({ queryKey: ['calendar-days', saved.id] })
      navigate(`/settings/calendars/${saved.id}`, { replace: true })
    },
  })
  const conflict = save.error instanceof ApiError && save.error.status === 412
  const fieldErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  return (
    <section aria-labelledby="calendar-title">
      <p>
        <Link to="/settings/calendars">{t('calendars.back')}</Link>
      </p>
      <h2 id="calendar-title">{calendar ? t('calendars.edit_title', { name: localized(calendar.name, calendar.name_translations, i18n.locale) }) : t('calendars.create')}</h2>
      <p className={ui.hint}>{t('calendars.edit_hint')}</p>
      {conflict ? (
        <ConflictAlert
          onReload={() => {
            save.reset()
            void queryClient.invalidateQueries({ queryKey: ['calendars'] })
          }}
        />
      ) : (
        <ProblemAlert error={save.error} listErrors />
      )}
      <Form
        validationErrors={fieldErrors}
        onSubmit={(e) => {
          e.preventDefault()
          save.mutate()
        }}
      >
        {calendar ? (
          <p className={ui.hint}>{t('calendars.code_value', { code: calendar.code })}</p>
        ) : (
          <TextField name="code" value={draft.code} onChange={(v) => set({ code: v.toUpperCase() })} isRequired className={ui.field} validate={(v) => (/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(v) ? null : t('calendars.code_invalid'))}>
            <Label>{t('calendars.field_code')}</Label>
            <Input />
            <span className={ui.hint}>{t('calendars.code_hint')}</span>
            <FieldError className={ui.fieldError} />
          </TextField>
        )}
        <TextField name="name" value={draft.name} onChange={(v) => set({ name: v })} isRequired maxLength={200} className={ui.field}>
          <Label>{t('calendars.field_name')}</Label>
          <Input />
          <FieldError className={ui.fieldError} />
        </TextField>
        <div className={styles.calendarRow}>
          <TextField name="country" value={draft.country} onChange={(v) => set({ country: v.toUpperCase() })} maxLength={2} className={ui.field} validate={(v) => (!v || /^[A-Z]{2}$/.test(v) ? null : t('calendars.country_invalid'))}>
            <Label>{t('calendars.field_country')}</Label>
            <Input />
            <FieldError className={ui.fieldError} />
          </TextField>
          <TextField name="region" value={draft.region} onChange={(v) => set({ region: v.toUpperCase() })} maxLength={6} className={ui.field} validate={(v) => (!v || /^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(v) ? null : t('calendars.region_invalid'))}>
            <Label>{t('calendars.field_region')}</Label>
            <Input />
            <span className={ui.hint}>{t('calendars.region_hint')}</span>
            <FieldError className={ui.fieldError} />
          </TextField>
        </div>
        {isParent ? (
          <p className={ui.hint}>{t('calendars.is_parent')}</p>
        ) : (
          <Select name="extends_id" selectedKey={draft.extends_id} onSelectionChange={(k) => set({ extends_id: String(k) })} className={ui.field}>
            <Label>{t('calendars.field_extends')}</Label>
            <Button>
              <SelectValue />
            </Button>
            <span className={ui.hint}>{t('calendars.extends_hint')}</span>
            <FieldError className={ui.fieldError} />
            <Popover className={ui.popover}>
              <ListBox className={ui.listBox}>
                <ListBoxItem id={NONE} className={ui.option}>
                  {t('calendars.extends_none')}
                </ListBoxItem>
                {parents.map((c) => (
                  <ListBoxItem key={c.id} id={c.id} className={ui.option}>
                    {localized(c.name, c.name_translations, i18n.locale)}
                  </ListBoxItem>
                ))}
              </ListBox>
            </Popover>
          </Select>
        )}
        <CheckboxGroup name="weekdays" value={draft.weekdays} onChange={(v) => set({ weekdays: v })} isRequired className={ui.field}>
          <Label>{t('calendars.field_weekdays')}</Label>
          <div className={styles.weekdays}>
            {WEEKDAYS.map((d) => (
              <Checkbox key={d} value={String(d)} className={ui.checkbox}>
                {weekdayName(i18n.locale, d)}
              </Checkbox>
            ))}
          </div>
          <FieldError className={ui.fieldError} />
        </CheckboxGroup>
        <div className={styles.calendarRow}>
          <TextField name="work_start" type="time" value={draft.work_start} onChange={(v) => set({ work_start: v })} isRequired className={ui.field}>
            <Label>{t('calendars.field_work_start')}</Label>
            <Input />
            <FieldError className={ui.fieldError} />
          </TextField>
          <TextField name="work_end" type="time" value={draft.work_end} onChange={(v) => set({ work_end: v })} isRequired className={ui.field}>
            <Label>{t('calendars.field_work_end')}</Label>
            <Input />
            <FieldError className={ui.fieldError} />
          </TextField>
        </div>
        <p className={ui.hint}>{t('calendars.work_hours_hint')}</p>
        <h3 id="holidays-title">{t('calendars.field_holidays')}</h3>
        {!draft.holidays.length ? (
          <EmptyState text={t('calendars.holidays_empty')} />
        ) : (
          <div className={ui.tableContainer}>
            <Table aria-labelledby="holidays-title" className={ui.table}>
              <TableHeader>
                <Column isRowHeader>{t('calendars.holiday_name')}</Column>
                <Column>{t('calendars.holiday_rule')}</Column>
                <Column>{t('calendars.holiday_observed')}</Column>
                <Column>{t('calendars.holiday_years')}</Column>
                <Column>{t('attachments.field_actions')}</Column>
              </TableHeader>
              <TableBody items={draft.holidays.map((rule, index) => ({ id: index, rule }))} dependencies={[i18n.locale]}>
                {({ id, rule }) => (
                  <Row id={id}>
                    <Cell>{localized(rule.name, rule.name_translations, i18n.locale)}</Cell>
                    <Cell>{ruleText(rule)}</Cell>
                    <Cell>{t('calendars.observed', { observed: rule.observed ?? NONE })}</Cell>
                    <Cell>{rule.from_year || rule.to_year ? t('calendars.years', { from: rule.from_year ?? '', to: rule.to_year ?? '' }) : t('calendars.years_all')}</Cell>
                    <Cell>
                      <div className={styles.rowActions}>
                        <Button className={ui.button} onPress={() => setEdited({ index: id, rule })} aria-label={t('calendars.holiday_edit_named', { name: rule.name })}>
                          {t('common.edit')}
                        </Button>
                        <Button className={ui.button} onPress={() => set({ holidays: draft.holidays.filter((_, i) => i !== id) })} aria-label={t('calendars.holiday_remove_named', { name: rule.name })}>
                          {t('calendars.holiday_remove')}
                        </Button>
                      </div>
                    </Cell>
                  </Row>
                )}
              </TableBody>
            </Table>
          </div>
        )}
        <Button className={ui.button} onPress={() => setEdited({ index: null, rule: { name: '', kind: 'fixed', month: 1, day: 1 } })}>
          {t('calendars.holiday_add')}
        </Button>
        {calendar ? (
          <Checkbox isSelected={draft.archived} onChange={(v) => set({ archived: v })} className={ui.checkbox}>
            {t('calendars.archived')}
          </Checkbox>
        ) : null}
        <div className={ui.actions}>
          <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending}>
            {t('common.save')}
          </SubmitButton>
        </div>
      </Form>
      {calendar ? <YearPreview calendar={calendar} /> : null}
      {edited ? (
        <HolidayDialog
          rule={edited.rule}
          isNew={edited.index === null}
          onClose={() => setEdited(null)}
          onSave={(rule) => {
            set({ holidays: edited.index === null ? [...draft.holidays, rule] : draft.holidays.map((r, i) => (i === edited.index ? rule : r)) })
            setEdited(null)
          }}
        />
      ) : null}
    </section>
  )
}

// Svátky uloženého kalendáře v roce včetně zděděných a náhradních dnů, aby admin pravidla ověřil.
function YearPreview({ calendar }: { calendar: WorkCalendar }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const [year, setYear] = useState(() => new Date().getFullYear())
  const days = useQuery({ queryKey: ['calendar-days', calendar.id, year, calendar.version], queryFn: () => api.get<WorkCalendarDays>(`/v1/settings/calendars/${calendar.id}/days`, { year }) })
  return (
    <section aria-labelledby="calendar-days-title" className={styles.preview}>
      <div className={ui.toolbar}>
        <h3 id="calendar-days-title">{t('calendars.days_title', { year })}</h3>
        <div className={styles.rowActions}>
          <Button className={ui.button} onPress={() => setYear((y) => y - 1)} aria-label={t('calendars.year_previous')}>
            ←
          </Button>
          <Button className={ui.button} onPress={() => setYear((y) => y + 1)} aria-label={t('calendars.year_next')}>
            →
          </Button>
        </div>
      </div>
      <p className={ui.hint}>{t('calendars.days_hint')}</p>
      {days.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : days.error ? (
        <ProblemAlert error={days.error} />
      ) : !days.data.items.length ? (
        <EmptyState text={t('calendars.days_empty')} />
      ) : (
        <ul className={styles.days}>
          {days.data.items.map((d) => (
            <li key={d.date}>
              <time dateTime={d.date}>{i18n.date(d.date)}</time> {localized(d.name, d.name_translations, i18n.locale)}
              {d.observed ? <span className={styles.tag}>{t('calendars.observed_day')}</span> : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

const num = (v: string) => (v.trim() === '' ? null : Number(v))

function HolidayDialog({ rule, isNew, onClose, onSave }: { rule: HolidayRule; isNew: boolean; onClose(): void; onSave(rule: HolidayRule): void }) {
  const t = useT()
  const i18n = useI18n()
  const [kind, setKind] = useState<HolidayRule['kind']>(rule.kind)
  const [observed, setObserved] = useState<string>(rule.observed ?? NONE)
  const [month, setMonth] = useState(String(rule.month ?? 1))
  const [weekday, setWeekday] = useState(String(rule.weekday ?? 1))
  const [n, setN] = useState(String(rule.n ?? 1))
  const months = Array.from({ length: 12 }, (_, i) => i + 1)
  const select = (name: string, label: string, value: string, onChange: (v: string) => void, options: { id: string; label: string }[]) => (
    <Select name={name} selectedKey={value} onSelectionChange={(k) => onChange(String(k))} className={ui.field}>
      <Label>{label}</Label>
      <Button>
        <SelectValue />
      </Button>
      <Popover className={ui.popover}>
        <ListBox className={ui.listBox} items={options}>
          {(o) => (
            <ListBoxItem id={o.id} className={ui.option}>
              {o.label}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </Select>
  )
  const yearValid = (v: string) => (!v || (/^\d{4}$/.test(v) && Number(v) >= 1900 && Number(v) <= 2200) ? null : t('calendars.year_invalid'))
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{isNew ? t('calendars.holiday_add') : t('calendars.holiday_edit')}</Heading>
          <Form
            onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              const base: HolidayRule = { name: String(data.get('name')).trim(), kind, ...(rule.name_translations ? { name_translations: rule.name_translations } : {}) }
              if (kind === 'fixed') Object.assign(base, { month: Number(month), day: Number(data.get('day')) })
              if (kind === 'easter') base.offset = Number(data.get('offset'))
              if (kind === 'nth_weekday') Object.assign(base, { month: Number(month), weekday: Number(weekday), n: Number(n) })
              if (kind === 'date') base.date = String(data.get('date'))
              if (kind !== 'easter' && observed !== NONE) base.observed = observed as HolidayRule['observed']
              const from = num(String(data.get('from_year') ?? ''))
              const to = num(String(data.get('to_year') ?? ''))
              if (from !== null) base.from_year = from
              if (to !== null) base.to_year = to
              onSave(base)
            }}
          >
            <TextField name="name" defaultValue={rule.name} isRequired maxLength={200} className={ui.field} autoFocus>
              <Label>{t('calendars.holiday_name')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            {select('kind', t('calendars.holiday_kind'), kind, (v) => setKind(v as HolidayRule['kind']), KINDS.map((k) => ({ id: k, label: t('calendars.kind', { kind: k }) })))}
            {kind === 'fixed' || kind === 'nth_weekday' ? select('month', t('calendars.holiday_month'), month, setMonth, months.map((m) => ({ id: String(m), label: monthName(i18n.locale, m) }))) : null}
            {kind === 'fixed' ? (
              <TextField name="day" defaultValue={String(rule.day ?? 1)} isRequired className={ui.field} validate={(v) => (/^\d{1,2}$/.test(v) && Number(v) >= 1 && Number(v) <= 31 ? null : t('calendars.day_invalid'))}>
                <Label>{t('calendars.holiday_day')}</Label>
                <Input inputMode="numeric" />
                <FieldError className={ui.fieldError} />
              </TextField>
            ) : null}
            {kind === 'easter' ? (
              <TextField name="offset" defaultValue={String(rule.offset ?? 0)} isRequired className={ui.field} validate={(v) => (/^-?\d{1,3}$/.test(v) && Math.abs(Number(v)) <= 100 ? null : t('calendars.offset_invalid'))}>
                <Label>{t('calendars.holiday_offset')}</Label>
                <Input inputMode="numeric" />
                <span className={ui.hint}>{t('calendars.offset_hint')}</span>
                <FieldError className={ui.fieldError} />
              </TextField>
            ) : null}
            {kind === 'nth_weekday' ? (
              <>
                {select('n', t('calendars.holiday_n'), n, setN, ['1', '2', '3', '4', '5', '-1'].map((x) => ({ id: x, label: t('calendars.nth', { n: x === '-1' ? 'last' : x }) })))}
                {select('weekday', t('calendars.holiday_weekday'), weekday, setWeekday, WEEKDAYS.map((d) => ({ id: String(d), label: weekdayName(i18n.locale, d) })))}
              </>
            ) : null}
            {kind === 'date' ? (
              <TextField name="date" type="date" defaultValue={rule.date ?? ''} isRequired className={ui.field}>
                <Label>{t('calendars.holiday_date')}</Label>
                <Input />
                <FieldError className={ui.fieldError} />
              </TextField>
            ) : null}
            {kind !== 'easter' ? select('observed', t('calendars.holiday_observed'), observed, setObserved, OBSERVED.map((o) => ({ id: o, label: t('calendars.observed', { observed: o }) }))) : null}
            <div className={styles.calendarRow}>
              <TextField name="from_year" defaultValue={rule.from_year ? String(rule.from_year) : ''} className={ui.field} validate={yearValid}>
                <Label>{t('calendars.holiday_from_year')}</Label>
                <Input inputMode="numeric" />
                <FieldError className={ui.fieldError} />
              </TextField>
              <TextField name="to_year" defaultValue={rule.to_year ? String(rule.to_year) : ''} className={ui.field} validate={yearValid}>
                <Label>{t('calendars.holiday_to_year')}</Label>
                <Input inputMode="numeric" />
                <FieldError className={ui.fieldError} />
              </TextField>
            </div>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`}>
                {t('calendars.holiday_apply')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
