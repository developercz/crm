import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { Autocomplete, Button, Collection, Dialog, Header, Input, Keyboard, Menu, MenuItem, MenuSection, Modal, ModalOverlay, SearchField, Text } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { SearchHit, SearchResults, SearchType } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { readRecent, type RecentEntry } from './recent'
import styles from './GlobalSearch.module.css'

// Typy výsledků a stránka záznamu, kterou otevírají. Typ se v nabídce ukáže, až má UI jeho stránku.
const TYPES: Record<SearchType, { key: string; path?: (id: string) => string }> = {
  account: { key: 'search.type_account', path: (id) => `/accounts/${id}` },
  contact: { key: 'search.type_contact', path: (id) => `/contacts/${id}` },
  lead: { key: 'search.type_lead', path: (id) => `/leads/${id}` },
  deal: { key: 'search.type_deal', path: (id) => `/deals/${id}` },
}

// Stejné minimum jako v kontraktu (searchRecords, q minLength).
const MIN_TERM = 2
const TYPING_DELAY_MS = 250
const ALL_LIMIT = 50

type Entry = { id: string; hit?: SearchHit; more?: SearchType; recent?: RecentEntry }
type Section = { id: string; title: string; entries: Entry[] }

// Globální hledání (UX 4, ADR-112). Otevře ho tlačítko v liště nebo Ctrl+K a Cmd+K.
// Šipky vybírají výsledek, Enter ho otevře, Esc vymaže výraz a podruhé hledání zavře.
// S prázdným výrazem nabídka ukazuje nedávno zobrazené záznamy (ADR-125).
export function GlobalSearch() {
  const t = useT()
  const api = useApi()
  const navigate = useNavigate()
  const { user } = useSession()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [term, setTerm] = useState('')
  const [expanded, setExpanded] = useState<SearchType | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Dotaz až po krátké prodlevě, ne po každém znaku.
  useEffect(() => {
    const id = setTimeout(() => {
      setTerm(text.trim())
      setExpanded(null)
    }, TYPING_DELAY_MS)
    return () => clearTimeout(id)
  }, [text])

  const ready = term.length >= MIN_TERM
  const results = useQuery({
    queryKey: ['search', term, expanded],
    enabled: open && ready,
    queryFn: () => api.get<SearchResults>('/v1/search', expanded ? { q: term, type: expanded, limit: ALL_LIMIT } : { q: term }),
  })
  const groups = (results.data?.groups ?? []).filter((g) => TYPES[g.type].path && g.items.length)

  const close = () => {
    setOpen(false)
    setText('')
    setTerm('')
    setExpanded(null)
  }
  const entries = (g: SearchResults['groups'][number]): Entry[] => [
    ...g.items.map((hit) => ({ id: `${g.type}:${hit.id}`, hit })),
    ...(g.has_more && expanded !== g.type ? [{ id: `more:${g.type}`, more: g.type }] : []),
  ]
  const recent = open && !text.trim() ? readRecent(user.id).filter((r) => TYPES[r.type]?.path) : []
  const sections: Section[] = recent.length
    ? [{ id: 'recent', title: t('search.recent'), entries: recent.map((r) => ({ id: `recent:${r.type}:${r.id}`, recent: r })) }]
    : groups.map((g) => ({ id: g.type, title: t(TYPES[g.type].key), entries: entries(g) }))
  const act = (id: string) => {
    const entry = sections.flatMap((s) => s.entries).find((e) => e.id === id)
    const target = entry?.hit ?? entry?.recent
    if (entry?.more) setExpanded(entry.more)
    else if (target) {
      navigate(TYPES[target.type].path!(target.id))
      close()
    }
  }
  const emptyText = !ready
    ? t('search.hint', { min: MIN_TERM })
    : results.isError
      ? t('search.failed')
      : results.isPending || term !== text.trim()
        ? t('common.loading')
        : t('search.no_results')

  return (
    <>
      <Button className={styles.trigger} onPress={() => setOpen(true)} aria-keyshortcuts="Control+K Meta+K">
        <span>{t('search.open')}</span>
        <Keyboard className={styles.shortcut} aria-hidden="true">
          {t('search.shortcut')}
        </Keyboard>
      </Button>
      <ModalOverlay className={styles.overlay} isDismissable isOpen={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
        <Modal className={styles.modal}>
          <Dialog className={styles.dialog} aria-label={t('search.title')}>
            <Autocomplete inputValue={text} onInputChange={setText}>
              <SearchField className={styles.field} aria-label={t('search.label')} autoFocus>
                <Input className={styles.input} placeholder={t('search.placeholder')} />
              </SearchField>
              <Menu
                className={styles.results}
                aria-label={t('search.results')}
                items={sections}
                onAction={(key) => act(String(key))}
                renderEmptyState={() => (
                  <p className={styles.state} role="status">
                    {emptyText}
                  </p>
                )}
              >
                {(s) => (
                  <MenuSection id={s.id} className={styles.section}>
                    <Header className={styles.header}>{s.title}</Header>
                    <Collection items={s.entries}>
                      {(e) =>
                        e.recent ? (
                          <MenuItem id={e.id} textValue={e.recent.title} className={styles.item}>
                            <Text slot="label">{e.recent.title}</Text>
                            <Text slot="description" className={styles.subtitle}>
                              {t('search.kind', { type: e.recent.type })}
                            </Text>
                          </MenuItem>
                        ) : e.hit ? (
                          <MenuItem id={e.id} textValue={e.hit.title} className={styles.item}>
                            <Text slot="label">{e.hit.title}</Text>
                            {e.hit.subtitle ? (
                              <Text slot="description" className={styles.subtitle}>
                                {e.hit.subtitle}
                              </Text>
                            ) : null}
                          </MenuItem>
                        ) : (
                          <MenuItem id={e.id} className={`${styles.item} ${styles.more}`}>
                            {t('search.show_all', { type: e.more! })}
                          </MenuItem>
                        )
                      }
                    </Collection>
                  </MenuSection>
                )}
              </Menu>
            </Autocomplete>
            {/* Počet nalezených výsledků se oznámí čtečce, prázdný výsledek oznamuje stav nabídky (WCAG 4.1.3). */}
            <p className="visually-hidden" role="status">
              {ready && results.data && term === text.trim() && groups.length ? t('search.result_count', { count: groups.reduce((n, g) => n + g.items.length, 0) }) : ''}
            </p>
          </Dialog>
        </Modal>
      </ModalOverlay>
    </>
  )
}
