import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router'
import { Button, GridList, GridListItem, ToggleButton, ToggleButtonGroup, useDragAndDrop, type Key } from 'react-aria-components'
import type { Block, TemplateContent } from '@crm/email-templates'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Field, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { DEFAULT_LIMITS } from '@crm/conditions'
import { BlockProperties, conditionFieldsOf } from './BlockProperties'
import { addLocale, ADDABLE, check, createBlock, errorsByBlock, findBlock, insertBlock, moveBlock, newContent, removeBlock, removeLocale, reorderRoot, updateBlock, type BlockType } from './editorModel'
import { MarkupField, SelectField } from './fields'
import { parsePlain, serializeInline } from './markup'

type Template = Schemas['Template']
type FieldErrorItem = { field: string; message: string }

// Editor šablony e-mailu (ADR-264): bloky s přetažením i ovládáním klávesnicí, vlastnosti bloku, jazykové varianty,
// náhled z API v iframe se sandbox bez skriptů na šířce počítače i mobilu, náhled s daty odběratele a testovací odeslání
// podle oprávnění. Kontrola před uložením je stejná funkce jako v API.
export function TemplateEditorPage() {
  const { id } = useParams()
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const navigate = useNavigate()
  const client = useQueryClient()
  const canWrite = session.can('mk:templates:write')
  const template = useQuery({ queryKey: ['template', id], queryFn: () => api.get<Template>(`/v1/templates/${id}`), enabled: !!id })
  const locales = useQuery({ queryKey: ['template-locales'], queryFn: () => api.get<{ items: Schemas['TemplateLocaleOption'][] }>('/v1/template-locales') })
  const policies = useQuery({ queryKey: ['policies'], queryFn: () => api.get<Schemas['Policies']>('/v1/settings/policies'), enabled: session.can('mk:settings:read') })
  const attributes = useQuery({ queryKey: ['template-attributes'], queryFn: () => api.get<{ items: Schemas['TemplateAttribute'][] }>('/v1/template-attributes') })
  const [name, setName] = useState('')
  const [content, setContent] = useState<TemplateContent | null>(null)
  const [editLocale, setEditLocale] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [errors, setErrors] = useState<FieldErrorItem[]>([])
  const [dirty, setDirty] = useState(false)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const summaryRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (id && template.data) {
      setName(template.data.name)
      setContent(template.data.content as TemplateContent)
      setEditLocale((e) => (e && template.data.content.locales.includes(e) ? e : template.data.content.default_locale))
    }
    if (!id && !content) {
      const locale = session.user.tenant.default_locale
      setContent(newContent(locale, (k) => t(k)))
      setEditLocale(locale)
    }
  }, [id, template.data])

  const change = (next: TemplateContent) => {
    setContent(next)
    setDirty(true)
    setSavedAt(null)
  }

  const options = useMemo(() => {
    const values = policies.data?.values as Record<string, unknown> | undefined
    const maxNodes = values?.segment_condition_max_nodes as number | undefined
    return {
      allowedLocales: locales.data ? locales.data.items.filter((l) => l.footer_texts).map((l) => l.locale) : null,
      imageHosts: (values?.template_image_hosts as string[] | undefined) ?? null,
      maxBlocks: (values?.template_max_blocks as number | undefined) ?? null,
      attributes: attributes.data ? attributes.data.items.map((a) => ({ key: a.key, type: a.type })) : null,
      conditionFields: attributes.data ? conditionFieldsOf(attributes.data.items) : null,
      ...(maxNodes ? { conditionLimits: { ...DEFAULT_LIMITS, maxNodes } } : {}),
    }
  }, [locales.data, policies.data, attributes.data])

  const save = useMutation({
    mutationFn: (c: TemplateContent) => (id ? api.patch<Template>(`/v1/templates/${id}`, { name, content: c }, { ifMatch: template.data!.version }) : api.post<Template>('/v1/templates', { name, content: c })),
    onSuccess: (saved) => {
      client.setQueryData(['template', saved.id], saved)
      void client.invalidateQueries({ queryKey: ['templates'] })
      void client.invalidateQueries({ queryKey: ['template-versions', saved.id] })
      setDirty(false)
      setErrors([])
      setSavedAt(saved.current_version)
      if (!id) void navigate(`/templates/${saved.id}`, { replace: true })
    },
    onError: (e) => {
      if (e instanceof ApiError && e.problem.errors?.length) {
        setErrors(e.problem.errors)
        summaryRef.current?.focus()
      }
    },
  })

  if (id && template.isPending) return <Loading />
  if (id && template.error) return <ProblemAlert error={template.error} />
  if (!content) return <Loading />

  const byBlock = errorsByBlock(content, errors)
  const block = selected ? findBlock(content, selected) : null
  const nameError = errors.find((e) => e.field === 'name')?.message
  const submit = () => {
    const issues = check(content, options, t)
    if (!name.trim()) issues.unshift({ field: 'name', message: t('api.schema.min_length', { limit: 1 }) })
    if (issues.length) {
      setErrors(issues)
      requestAnimationFrame(() => summaryRef.current?.focus())
      return
    }
    save.mutate(content)
  }

  const localeName = (l: string) => i18n.languageName(l)
  const addable = (locales.data?.items ?? []).filter((l) => l.footer_texts && !content.locales.includes(l.locale))

  return (
    <>
      <PageHeader title={id ? (template.data?.name ?? '') : t('web.templates.new')} />
      <p>
        <Link to="/templates">{t('web.templates.back')}</Link>
      </p>
      <div ref={summaryRef} tabIndex={-1} className={errors.length ? 'alert' : 'sr-only'} role={errors.length ? 'alert' : undefined}>
        {errors.length ? (
          <>
            <p>{t('web.templates.errors_title', { count: errors.length })}</p>
            <ul>
              {[...byBlock.general, ...[...byBlock.blocks].map(([blockId, msgs]) => ({ field: blockId, message: msgs.join(' ') }))].map((e, i) => (
                <li key={i}>
                  {e.message}{' '}
                  {findBlock(content, e.field) ? (
                    <Button className="link-button" onPress={() => setSelected(e.field)}>
                      {t('web.templates.go_to_block')}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
      <form
        className="template-editor"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <section className="panel" aria-labelledby="tpl-basics">
          <h2 id="tpl-basics">{t('web.templates.basics')}</h2>
          <Field label={t('web.templates.name')} name="name" value={name} onChange={(v) => (setName(v), setDirty(true))} isRequired isReadOnly={!canWrite} {...(nameError ? { error: nameError } : {})} />
          <div className="toolbar">
            <SelectField<string> label={t('web.templates.edit_locale')} value={editLocale} options={content.locales.map((l) => ({ value: l, label: localeName(l) }))} onChange={setEditLocale} description={t('web.templates.edit_locale_hint')} />
            <SelectField<string> label={t('web.templates.default_locale')} value={content.default_locale} isDisabled={!canWrite} options={content.locales.map((l) => ({ value: l, label: localeName(l) }))} onChange={(l) => change({ ...content, default_locale: l })} />
          </div>
          {canWrite ? (
            <div className="toolbar">
              {addable.length ? (
                <SelectField<string>
                  label={t('web.templates.add_locale')}
                  value=""
                  options={[{ value: '', label: t('web.templates.choose_locale') }, ...addable.map((l) => ({ value: l.locale, label: localeName(l.locale) }))]}
                  onChange={(l) => {
                    if (!l) return
                    change(addLocale(content, l))
                    setEditLocale(l)
                  }}
                />
              ) : null}
              {content.locales.length > 1 && editLocale !== content.default_locale ? (
                <Btn
                  variant="secondary"
                  onPress={() => {
                    change(removeLocale(content, editLocale))
                    setEditLocale(content.default_locale)
                  }}
                >
                  {t('web.templates.remove_locale', { locale: localeName(editLocale) })}
                </Btn>
              ) : null}
            </div>
          ) : null}
          <MarkupField key={`subject-${editLocale}`} label={t('web.templates.subject')} initial={serializeInline(content.subject[editLocale] ?? [])} rows={1} parse={(s) => parsePlain(s, false)} onChange={(v) => change({ ...content, subject: { ...content.subject, [editLocale]: v } })} description={t('web.templates.subject_hint')} errors={errors.filter((e) => e.field.startsWith(`content.subject.${editLocale}`)).map((e) => e.message)} isReadOnly={!canWrite} />
          <Field key={`pre-${editLocale}`} label={t('web.templates.preheader')} name="preheader" value={content.preheader[editLocale] ?? ''} onChange={(v) => change({ ...content, preheader: { ...content.preheader, [editLocale]: v } })} description={t('web.templates.preheader_hint')} isReadOnly={!canWrite} />
        </section>

        <div className="editor-columns">
          <section className="panel" aria-labelledby="tpl-blocks">
            <h2 id="tpl-blocks">{t('web.templates.blocks')}</h2>
            <p className="hint">{t('web.templates.blocks_hint')}</p>
            <BlockList content={content} locale={editLocale} selected={selected} errors={byBlock.blocks} readOnly={!canWrite} onSelect={setSelected} onChange={change} />
            {canWrite ? (
              <div className="palette" role="group" aria-label={t('web.templates.palette')}>
                {ADDABLE.map((type: BlockType) => (
                  <Btn
                    key={type}
                    variant="secondary"
                    onPress={() => {
                      const b = createBlock(type, content, t)
                      change(insertBlock(content, b))
                      setSelected(b.id)
                    }}
                  >
                    {t('web.templates.add_block', { type: t(`web.templates.block_${type}`) })}
                  </Btn>
                ))}
              </div>
            ) : null}
          </section>
          {block ? (
            <BlockProperties
              content={content}
              block={block}
              locale={editLocale}
              errors={byBlock.blocks.get(block.id) ?? []}
              attributes={attributes.data?.items ?? []}
              readOnly={!canWrite}
              onChange={(next: Block) => change(updateBlock(content, block.id, () => next))}
              onContent={change}
              onSelect={setSelected}
            />
          ) : (
            <section className="panel properties" aria-labelledby="properties-title">
              <h2 id="properties-title">{t('web.templates.properties_none')}</h2>
              <p className="hint">{t('web.templates.properties_hint')}</p>
            </section>
          )}
        </div>

        <ProblemAlert error={save.error instanceof ApiError && save.error.problem.errors?.length ? null : save.error} />
        <p className="status" role="status">
          {savedAt ? t('web.templates.saved', { version: savedAt }) : ''}
        </p>
        {canWrite ? (
          <div className="actions">
            <Btn type="submit" isDisabled={save.isPending}>
              {t('web.common.save')}
            </Btn>
          </div>
        ) : null}
      </form>
      <PreviewPanel content={content} locale={editLocale} />
      {id && template.data ? <TestSendPanel templateId={id} version={template.data.current_version} locale={editLocale} dirty={dirty} /> : null}
      {id && template.data ? <VersionsPanel templateId={id} onRestore={(c) => (change(c), setEditLocale(c.default_locale))} readOnly={!canWrite} /> : null}
    </>
  )
}

function blockSummary(b: Block, locale: string): string {
  const text = (nodes: { type: string; text?: string; name?: string; children?: unknown[] }[] | undefined): string => (nodes ?? []).map((n) => (n.type === 'text' ? n.text : n.type === 'var' ? `{{${n.name}}}` : text(n.children as never))).join('')
  switch (b.type) {
    case 'heading':
      return text(b.text[locale])
    case 'text': {
      const first = b.content[locale]?.[0]
      return first ? (first.type === 'paragraph' ? text(first.children) : text(first.items[0])) : ''
    }
    case 'image':
      return b.alt[locale] || b.src
    case 'button':
      return b.label[locale] ?? ''
    default:
      return ''
  }
}

function BlockList(props: { content: TemplateContent; locale: string; selected: string | null; errors: Map<string, string[]>; readOnly: boolean; onSelect(id: string): void; onChange(c: TemplateContent): void }) {
  const { t } = useI18n()
  const { content } = props
  const { dragAndDropHooks } = useDragAndDrop({
    getItems: (keys) => [...keys].map((key) => ({ 'text/plain': String(key) })),
    onReorder(e) {
      const moving = [...e.keys].map(String)
      const rest = content.blocks.map((b) => b.id).filter((i) => !moving.includes(i))
      let at = rest.indexOf(String(e.target.key))
      if (e.target.dropPosition === 'after') at += 1
      rest.splice(at, 0, ...moving)
      props.onChange(reorderRoot(content, rest))
    },
  })
  const label = (b: Block) => {
    const summary = blockSummary(b, props.locale).slice(0, 60)
    return summary ? t('web.templates.block_label', { type: t(`web.templates.block_${b.type}`), summary }) : t(`web.templates.block_${b.type}`)
  }
  return (
    <GridList
      aria-label={t('web.templates.blocks')}
      className="block-list"
      items={content.blocks}
      dependencies={[props.errors, props.locale, props.readOnly]}
      selectionMode="single"
      disallowEmptySelection={false}
      selectedKeys={props.selected && content.blocks.some((b) => b.id === props.selected) ? [props.selected] : []}
      onSelectionChange={(keys) => {
        const k = [...(keys as Set<Key>)][0]
        if (k !== undefined) props.onSelect(String(k))
      }}
      {...(props.readOnly ? {} : { dragAndDropHooks })}
    >
      {(b) => {
        const errs = props.errors.get(b.id) ?? (b.type === 'columns' ? b.columns.flatMap((c) => c.blocks.flatMap((x) => props.errors.get(x.id) ?? [])) : [])
        const footer = b.type === 'footer'
        return (
          <GridListItem id={b.id} textValue={errs.length ? `${label(b)} ${t('web.templates.block_has_errors', { count: errs.length })}` : label(b)} className={`block-item${errs.length ? ' has-error' : ''}`}>
            {!props.readOnly && !footer ? (
              <Button slot="drag" className="drag-handle" aria-label={t('web.templates.drag', { block: label(b) })}>
                ⋮⋮
              </Button>
            ) : null}
            <span className="block-title">{label(b)}</span>
            {errs.length ? <span className="badge badge-error">{t('web.templates.block_has_errors', { count: errs.length })}</span> : null}
            {!props.readOnly && !footer ? (
              <span className="block-actions">
                <Button className="icon-button" aria-label={t('web.templates.move_up', { block: label(b) })} onPress={() => props.onChange(moveBlock(content, b.id, -1))}>
                  ↑
                </Button>
                <Button className="icon-button" aria-label={t('web.templates.move_down', { block: label(b) })} onPress={() => props.onChange(moveBlock(content, b.id, 1))}>
                  ↓
                </Button>
                <Button className="icon-button" aria-label={t('web.templates.remove', { block: label(b) })} onPress={() => props.onChange(removeBlock(content, b.id))}>
                  ×
                </Button>
              </span>
            ) : null}
          </GridListItem>
        )
      }}
    </GridList>
  )
}

function PreviewPanel({ content, locale }: { content: TemplateContent; locale: string }) {
  const api = useApi()
  const session = useSession()
  const { t } = useI18n()
  const [mode, setMode] = useState<'desktop' | 'mobile'>('desktop')
  const [email, setEmail] = useState('')
  const [notFound, setNotFound] = useState(false)
  const preview = useMutation({
    mutationFn: async (forSubscriber: boolean) => {
      setNotFound(false)
      if (!forSubscriber) return { preview: await api.post<Schemas['TemplatePreview']>('/v1/template-previews', { content, locale }), email: null }
      const found = await api.get<{ items: Schemas['Subscriber'][] }>('/v1/subscribers', { email: email.trim().toLowerCase(), limit: 1 })
      const sub = found.items[0]
      if (!sub) {
        setNotFound(true)
        return null
      }
      return { preview: await api.post<Schemas['TemplatePreview']>('/v1/template-previews/subscriber', { content, subscriber_id: sub.id }), email: sub.email }
    },
  })
  const result = preview.data
  const personal = session.can('mk:templates:preview_personal') && session.can('mk:subscribers:read')
  return (
    <section className="panel" aria-labelledby="tpl-preview">
      <h2 id="tpl-preview">{t('web.templates.preview')}</h2>
      <div className="toolbar">
        <Btn variant="secondary" onPress={() => preview.mutate(false)} isDisabled={preview.isPending}>
          {t('web.templates.preview_refresh')}
        </Btn>
        <ToggleButtonGroup aria-label={t('web.templates.preview_width')} selectionMode="single" disallowEmptySelection selectedKeys={[mode]} onSelectionChange={(k) => setMode([...k][0] as 'desktop' | 'mobile')} className="segmented">
          <ToggleButton id="desktop">{t('web.templates.preview_desktop')}</ToggleButton>
          <ToggleButton id="mobile">{t('web.templates.preview_mobile')}</ToggleButton>
        </ToggleButtonGroup>
      </div>
      {personal ? (
        <form
          className="toolbar"
          onSubmit={(e) => {
            e.preventDefault()
            preview.mutate(true)
          }}
        >
          <Field label={t('web.templates.preview_subscriber')} name="preview-email" type="email" value={email} onChange={setEmail} description={t('web.templates.preview_subscriber_hint')} {...(notFound ? { error: t('web.templates.preview_subscriber_not_found') } : {})} />
          <Btn type="submit" variant="secondary" isDisabled={preview.isPending || !email.trim()}>
            {t('web.templates.preview_for_subscriber')}
          </Btn>
        </form>
      ) : null}
      <ProblemAlert error={preview.error} />
      {preview.error instanceof ApiError && preview.error.problem.errors?.length ? (
        <ul className="field-error">
          {preview.error.problem.errors.map((e, i) => (
            <li key={i}>{e.message}</li>
          ))}
        </ul>
      ) : null}
      {result ? (
        <>
          <dl className="facts">
            <dt>{t('web.templates.subject')}</dt>
            <dd>{result.preview.subject}</dd>
            <dt>{t('web.templates.preview_locale')}</dt>
            <dd>{result.preview.locale}</dd>
            {result.email ? (
              <>
                <dt>{t('web.templates.preview_for')}</dt>
                <dd>{result.email}</dd>
              </>
            ) : null}
          </dl>
          {result.preview.warnings.length ? (
            <ul className="warnings">
              {result.preview.warnings.map((w, i) => (
                <li key={i}>{w.message}</li>
              ))}
            </ul>
          ) : null}
          {/* Náhled na šířce počítače se na úzké obrazovce posouvá uvnitř oblasti, která jde posouvat i z klávesnice. */}
          <div className={`preview-frame preview-${mode}`} role="region" tabIndex={0} aria-label={t('web.templates.preview_area')}>
            <iframe title={t('web.templates.preview_frame', { subject: result.preview.subject })} sandbox="" srcDoc={result.preview.html} />
          </div>
          <details>
            <summary>{t('web.templates.preview_text')}</summary>
            <pre className="preview-text">{result.preview.text}</pre>
          </details>
        </>
      ) : (
        <p className="hint">{t('web.templates.preview_hint')}</p>
      )}
    </section>
  )
}

function TestSendPanel({ templateId, version, locale, dirty }: { templateId: string; version: number; locale: string; dirty: boolean }) {
  const api = useApi()
  const session = useSession()
  const { t } = useI18n()
  const send = useMutation({ mutationFn: () => api.post<Schemas['TemplateTestSend']>(`/v1/templates/${templateId}/test-sends`, { version, locale }) })
  if (!session.can('mk:templates:test_send')) return null
  return (
    <section className="panel" aria-labelledby="tpl-test">
      <h2 id="tpl-test">{t('web.templates.test_title')}</h2>
      <p className="hint">{t('web.templates.test_hint')}</p>
      {dirty ? <p className="hint">{t('web.templates.test_unsaved')}</p> : null}
      <Btn variant="secondary" onPress={() => send.mutate()} isDisabled={send.isPending || dirty}>
        {t('web.templates.test_send')}
      </Btn>
      <ProblemAlert error={send.error} />
      <p className="status" role="status">
        {send.data ? t('web.templates.test_queued', { recipient: send.data.recipient }) : ''}
      </p>
    </section>
  )
}

function VersionsPanel({ templateId, onRestore, readOnly }: { templateId: string; onRestore(c: TemplateContent): void; readOnly: boolean }) {
  const api = useApi()
  const i18n = useI18n()
  const { t } = i18n
  const q = useQuery({ queryKey: ['template-versions', templateId], queryFn: () => api.get<{ items: Schemas['TemplateVersionSummary'][] }>(`/v1/templates/${templateId}/versions`) })
  const restore = useMutation({ mutationFn: (v: number) => api.get<Schemas['TemplateVersion']>(`/v1/templates/${templateId}/versions/${v}`), onSuccess: (v) => onRestore(v.content as TemplateContent) })
  return (
    <section className="panel" aria-labelledby="tpl-versions">
      <h2 id="tpl-versions">{t('web.templates.versions')}</h2>
      <p className="hint">{t('web.templates.versions_hint')}</p>
      {q.isPending ? (
        <Loading />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.templates.version')}</th>
                <th scope="col">{t('web.templates.created')}</th>
                <th scope="col">{t('web.templates.locales')}</th>
                <th scope="col">{t('web.templates.version_state')}</th>
                {readOnly ? null : <th scope="col">{t('web.templates.actions')}</th>}
              </tr>
            </thead>
            <tbody>
              {(q.data?.items ?? []).map((v) => (
                <tr key={v.version}>
                  <td>{i18n.number(v.version)}</td>
                  <td>{i18n.dateTime(v.created_at)}</td>
                  <td>{i18n.list(v.locales.map((l) => i18n.languageName(l)))}</td>
                  <td>{i18n.list([v.current ? t('web.templates.version_current') : '', v.pinned ? t('web.templates.version_pinned') : ''].filter(Boolean))}</td>
                  {readOnly ? null : (
                    <td>
                      {v.current ? null : (
                        <Btn variant="secondary" onPress={() => restore.mutate(v.version)} aria-label={t('web.templates.restore_for', { version: v.version })}>
                          {t('web.templates.restore')}
                        </Btn>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ProblemAlert error={q.error ?? restore.error} />
    </section>
  )
}
