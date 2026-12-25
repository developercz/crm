import { useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Checkbox, Column, Dialog, FieldError, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Row, SearchField, Select, SelectValue, Table, TableBody, TableHeader, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Locale, LocaleCreate, LocaleUpdate, MessageBundle } from '../../api/types'
import { usePolicies } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { ConflictAlert } from '../../components/ConflictAlert'
import { checkTranslation } from './icu'
import { Changed } from './ChangedCell'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const CODE = /^[a-z]{2,3}(-[A-Z]{2})?$/
const NONE = 'none'
const useLocales = () => {
  const api = useApi()
  return useQuery({ queryKey: ['locales', 'all'], queryFn: () => api.get<{ items: Locale[] }>('/v1/settings/locales', { include_disabled: true }) })
}

// Jazyky (UX 12, ADR-96): seznam s pokrytím překladů. Jazyk přidá a nastaví správce, texty překládá držitel crm:i18n:translate.
// Jazyk se nemaže, jen vypne. Výchozí jazyk firmy nejde vypnout.
export function LanguagesPage() {
  const t = useT()
  const { can } = useSession()
  const locales = useLocales()
  const policies = usePolicies()
  const [edited, setEdited] = useState<Locale | 'new' | null>(null)
  const admin = can('crm:settings:admin')
  const defaultLocale = String(policies.data?.values.default_locale ?? 'cs-CZ')
  const items = locales.data?.items ?? []
  return (
    <section aria-labelledby="languages-title">
      <div className={ui.toolbar}>
        <h2 id="languages-title">{t('settings.languages')}</h2>
        {admin ? (
          <Button className={`${ui.button} ${ui.primary}`} onPress={() => setEdited('new')}>
            {t('languages.create')}
          </Button>
        ) : null}
      </div>
      <p className={ui.hint}>{t('languages.intro')}</p>
      {locales.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : locales.error ? (
        <ProblemAlert error={locales.error} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="languages-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('languages.name')}</Column>
              <Column>{t('languages.code')}</Column>
              <Column>{t('languages.coverage')}</Column>
              <Column>{t('languages.fallback')}</Column>
              <Column>{t('common.status')}</Column>
              <Column>{t('mail.changed')}</Column>
              <Column>{t('attachments.field_actions')}</Column>
            </TableHeader>
            <TableBody items={items} dependencies={[defaultLocale, admin]}>
              {(l) => (
                <Row id={l.code}>
                  <Cell>
                    {l.name}
                    {l.code === defaultLocale ? <span className={ui.badge}> {t('languages.default')}</span> : null}
                  </Cell>
                  <Cell>
                    <code>{l.code}</code>
                  </Cell>
                  <Cell>{t('deals.percent', { value: l.coverage ?? 0 })}</Cell>
                  <Cell>{l.fallback ?? '—'}</Cell>
                  <Cell>{l.enabled ? t('languages.enabled') : t('languages.disabled')}</Cell>
                  <Cell>
                    <Changed by={l.changed_by} at={l.changed_at} />
                  </Cell>
                  <Cell>
                    <div className={ui.rowActions}>
                      {can('crm:i18n:translate') && l.code !== defaultLocale ? (
                        <Link className={ui.button} to={`/settings/languages/${l.code}`} aria-label={t('languages.translate_named', { name: l.name })}>
                          {t('languages.translate')}
                        </Link>
                      ) : null}
                      {admin ? (
                        <Button className={ui.button} onPress={() => setEdited(l)} aria-label={t('languages.edit_named', { name: l.name })}>
                          {t('common.edit')}
                        </Button>
                      ) : null}
                    </div>
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {edited ? <LocaleDialog locale={edited === 'new' ? null : edited} locales={items} isDefault={edited !== 'new' && edited.code === defaultLocale} onClose={() => setEdited(null)} /> : null}
    </section>
  )
}

function LocaleDialog({ locale, locales, isDefault, onClose }: { locale: Locale | null; locales: Locale[]; isDefault: boolean; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const [enabled, setEnabled] = useState(locale?.enabled ?? false)
  const [fallback, setFallback] = useState(locale?.fallback ?? NONE)
  const key = useRef(crypto.randomUUID())
  const save = useMutation({
    mutationFn: (body: LocaleCreate | LocaleUpdate) =>
      locale ? api.patch<Locale>(`/v1/settings/locales/${locale.code}`, body, { ifMatch: locale.version }) : api.post<Locale>('/v1/settings/locales', body, { idempotencyKey: key.current }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['locales'] })
      onClose()
    },
  })
  const fieldErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{locale ? t('languages.edit_title', { name: locale.name }) : t('languages.create')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              const name = String(data.get('name')).trim()
              if (locale) {
                const changes: LocaleUpdate = {}
                if (name !== locale.name) changes.name = name
                if (enabled !== locale.enabled) changes.enabled = enabled
                const fb = fallback === NONE ? null : fallback
                if (fb !== (locale.fallback ?? null)) changes.fallback = fb
                if (!Object.keys(changes).length) return onClose()
                save.mutate(changes)
              } else {
                save.mutate({ code: String(data.get('code')).trim(), name, enabled, ...(fallback !== NONE ? { fallback } : {}) })
              }
            }}
          >
            {save.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={save.error} listErrors /> : null}
            {locale ? null : (
              <TextField name="code" isRequired className={ui.field} validate={(v) => (CODE.test(v) ? null : t('languages.code_invalid'))} autoFocus>
                <Label>{t('languages.code')}</Label>
                <Input />
                <span className={ui.hint}>{t('languages.code_hint')}</span>
                <FieldError className={ui.fieldError} />
              </TextField>
            )}
            <TextField name="name" isRequired maxLength={100} defaultValue={locale?.name ?? ''} className={ui.field}>
              <Label>{t('languages.name')}</Label>
              <Input />
              <span className={ui.hint}>{t('languages.name_hint')}</span>
              <FieldError className={ui.fieldError} />
            </TextField>
            {isDefault ? null : (
              <Select selectedKey={fallback} onSelectionChange={(k) => setFallback(String(k))} className={ui.field}>
                <Label>{t('languages.fallback')}</Label>
                <Button>
                  <SelectValue />
                </Button>
                <Popover className={ui.popover}>
                  <ListBox className={ui.listBox}>
                    <ListBoxItem id={NONE} className={ui.option}>
                      {t('languages.fallback_default')}
                    </ListBoxItem>
                    {locales
                      .filter((l) => l.code !== locale?.code)
                      .map((l) => (
                        <ListBoxItem key={l.code} id={l.code} className={ui.option}>
                          {`${l.name} (${l.code})`}
                        </ListBoxItem>
                      ))}
                  </ListBox>
                </Popover>
              </Select>
            )}
            <Checkbox isSelected={enabled} onChange={setEnabled} isDisabled={isDefault} className={ui.checkbox}>
              {t('languages.enabled_label')}
            </Checkbox>
            <p className={ui.hint}>{isDefault ? t('languages.default_hint') : t('languages.enable_hint')}</p>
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

const PAGE = 50

// Editor textů UI jednoho jazyka (UX 12, ADR-96, ADR-108). Zdrojový text vedle překladu, hledání podle klíče a textu,
// jen chybějící překlady a kontrola syntaxe ICU a proměnných před uložením. Uložení nahradí celý balíček s If-Match.
export function TranslationEditorPage() {
  const { code } = useParams<{ code: string }>()
  const t = useT()
  const api = useApi()
  const policies = usePolicies()
  const source = String(policies.data?.values.default_locale ?? 'cs-CZ')
  const sourceBundle = useQuery({ queryKey: ['bundle', source, 'source'], enabled: !!policies.data, queryFn: () => api.get<MessageBundle>(`/v1/i18n/messages/${source}`, { resolved: false }) })
  const target = useQuery({ queryKey: ['bundle', code, 'own'], queryFn: () => api.get<MessageBundle>(`/v1/i18n/messages/${code}`, { resolved: false }) })
  // Potvrzení drží stránka, protože editor se po uložení nové verze balíčku vytvoří znovu.
  const [savedVersion, setSavedVersion] = useState<number | null>(null)
  if (!sourceBundle.data || !target.data) {
    const error = sourceBundle.error ?? target.error
    return error ? <ProblemAlert error={error} /> : <Skeleton lines={8} label={t('common.loading')} />
  }
  return <TranslationEditor key={`${code}-${target.data.version}`} code={code!} source={sourceBundle.data} target={target.data} saved={savedVersion === target.data.version} onSaved={setSavedVersion} />
}

function TranslationEditor({ code, source, target, saved, onSaved }: { code: string; source: MessageBundle; target: MessageBundle; saved: boolean; onSaved(version: number): void }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<Record<string, string>>(() => ({ ...target.messages }))
  const [query, setQuery] = useState('')
  const [onlyMissing, setOnlyMissing] = useState(true)
  const [limit, setLimit] = useState(PAGE)
  const keys = useMemo(() => Object.keys(source.messages).sort(), [source])
  const q = query.trim().toLowerCase()
  // Filtr nepřeložených vychází z uloženého balíčku, aby řádek nezmizel při psaní překladu.
  const visible = keys.filter((k) => (!onlyMissing || !target.messages[k]?.trim()) && (!q || k.includes(q) || source.messages[k]!.toLowerCase().includes(q) || (draft[k] ?? '').toLowerCase().includes(q)))
  const problems = Object.fromEntries(
    Object.entries(draft)
      .filter(([k, v]) => v.trim() && source.messages[k] !== undefined)
      .map(([k, v]) => [k, checkTranslation(source.messages[k]!, v, code)] as const)
      .filter(([, p]) => p),
  )
  const translated = keys.filter((k) => draft[k]?.trim()).length
  const save = useMutation({
    mutationFn: () => {
      const messages = Object.fromEntries(Object.entries(draft).filter(([k, v]) => v.trim() && source.messages[k] !== undefined))
      return api.put<MessageBundle>(`/v1/i18n/messages/${code}`, { messages }, { ifMatch: target.version })
    },
    onSuccess: async (bundle) => {
      onSaved(bundle.version)
      for (const k of [['bundle', code], ['locales']]) await queryClient.invalidateQueries({ queryKey: k })
    },
  })
  const apiErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  const conflict = save.error instanceof ApiError && save.error.status === 412
  const problemText = (k: string) => {
    const p = problems[k]
    if (apiErrors[k]) return apiErrors[k]
    if (!p) return null
    return p.kind === 'syntax' ? t('languages.icu_syntax') : t('languages.icu_variables', { missing: i18n.list(p.missing, 'unit') || '—', extra: i18n.list(p.extra, 'unit') || '—' })
  }
  return (
    <section aria-labelledby="translate-title">
      <p>
        <Link to="/settings/languages">{t('languages.back')}</Link>
      </p>
      <h2 id="translate-title">{t('languages.translate_title', { code })}</h2>
      <p className={ui.hint}>{t('languages.progress', { done: translated, total: keys.length })}</p>
      {saved ? (
        <p role="status" className={styles.pending}>
          {t('languages.saved')}
        </p>
      ) : null}
      {conflict ? (
        <ConflictAlert
          onReload={() => {
            save.reset()
            void queryClient.invalidateQueries({ queryKey: ['bundle', code] })
          }}
        />
      ) : (
        <ProblemAlert error={save.error} />
      )}
      <div className={ui.toolbar}>
        <SearchField className={ui.field} value={query} onChange={(v) => { setQuery(v); setLimit(PAGE) }}>
          <Label>{t('languages.search')}</Label>
          <Input />
        </SearchField>
        <Checkbox isSelected={onlyMissing} onChange={(v) => { setOnlyMissing(v); setLimit(PAGE) }} className={ui.checkbox}>
          {t('languages.only_missing')}
        </Checkbox>
      </div>
      <p className={ui.hint}>{t('languages.shown', { shown: Math.min(limit, visible.length), total: visible.length })}</p>
      <ol className={styles.stages}>
        {visible.slice(0, limit).map((k) => {
          const problem = problemText(k)
          return (
            <li key={k} className={styles.translation}>
              <code className={ui.hint}>{k}</code>
              <p className={styles.sourceText}>{source.messages[k]}</p>
              <TextField
                aria-label={t('languages.translation_of', { key: k })}
                value={draft[k] ?? ''}
                onChange={(v) => setDraft((d) => ({ ...d, [k]: v }))}
                isInvalid={!!problem}
                className={ui.field}
              >
                <TextArea rows={Math.min(4, Math.ceil((source.messages[k]?.length ?? 0) / 80) || 1)} />
                {problem ? <FieldError className={ui.fieldError}>{problem}</FieldError> : null}
              </TextField>
            </li>
          )
        })}
      </ol>
      {visible.length > limit ? (
        <Button className={ui.button} onPress={() => setLimit((l) => l + PAGE)}>
          {t('common.load_more')}
        </Button>
      ) : null}
      {Object.keys(problems).length ? <p role="status" className={styles.issues}>{t('languages.fix_first', { count: Object.keys(problems).length })}</p> : null}
      <div className={ui.actions}>
        <Button className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending || Object.keys(problems).length > 0} onPress={() => save.mutate()}>
          {t('languages.save')}
        </Button>
      </div>
    </section>
  )
}
