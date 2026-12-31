import { DEFAULT_THEME, type TemplateContent } from '../src/index.js'
import type { RenderContext } from '../src/render.js'

// Ukázková šablona se všemi druhy bloků ve dvou jazycích pro testy a očekávaný výstup.
export function sampleContent(): TemplateContent {
  return {
    locales: ['cs-CZ', 'en'],
    default_locale: 'cs-CZ',
    subject: { 'cs-CZ': [{ type: 'text', text: 'Novinky pro ' }, { type: 'var', name: 'first_name', fallback: 'vás' }], en: [{ type: 'text', text: 'News for ' }, { type: 'var', name: 'first_name', fallback: 'you' }] },
    preheader: { 'cs-CZ': 'Co je nového v prosinci', en: 'What is new in December' },
    theme: { ...DEFAULT_THEME },
    blocks: [
      { id: 'h1', type: 'heading', level: 1, align: 'left', text: { 'cs-CZ': [{ type: 'text', text: 'Dobrý den, ' }, { type: 'var', name: 'first_name', fallback: 'příteli' }], en: [{ type: 'text', text: 'Hello, ' }, { type: 'var', name: 'first_name', fallback: 'friend' }] } },
      {
        id: 't1',
        type: 'text',
        align: 'left',
        content: {
          'cs-CZ': [
            { type: 'paragraph', children: [{ type: 'text', text: 'Máme pro vás ' }, { type: 'text', text: 'nové', bold: true }, { type: 'text', text: ' funkce a ' }, { type: 'link', href: 'https://www.example.com/novinky?utm_source=newsletter&utm_medium=email', children: [{ type: 'text', text: 'přehled novinek' }] }, { type: 'text', text: '.' }] },
            { type: 'list', ordered: false, items: [[{ type: 'text', text: 'rychlejší vyhledávání' }], [{ type: 'text', text: 'export', italic: true }]] },
            { type: 'paragraph', children: [{ type: 'text', text: 'Odběr potvrzen ' }, { type: 'var', name: 'confirmed_at' }, { type: 'text', text: '.\nDotazy na ' }, { type: 'link', href: 'mailto:podpora@example.com', children: [{ type: 'text', text: 'podpora@example.com' }] }] },
          ],
          en: [
            { type: 'paragraph', children: [{ type: 'text', text: 'We have ' }, { type: 'text', text: 'new', bold: true }, { type: 'text', text: ' features and a ' }, { type: 'link', href: 'https://www.example.com/en/news', children: [{ type: 'text', text: 'news overview' }] }, { type: 'text', text: '.' }] },
            { type: 'list', ordered: true, items: [[{ type: 'text', text: 'faster search' }], [{ type: 'text', text: 'export', italic: true }]] },
            { type: 'paragraph', children: [{ type: 'text', text: 'Subscribed on ' }, { type: 'var', name: 'confirmed_at' }, { type: 'text', text: '.' }] },
          ],
        },
      },
      { id: 'i1', type: 'image', src: 'https://img.example.com/banner.png', alt: { 'cs-CZ': 'Nová verze aplikace', en: 'New app version' }, width: 552, align: 'center', href: 'https://www.example.com/app' },
      { id: 'b1', type: 'button', label: { 'cs-CZ': 'Vyzkoušet', en: 'Try it' }, href: { 'cs-CZ': 'https://www.example.com/zkusit', en: 'https://www.example.com/en/try' }, align: 'center', color: '#0b5d4b', text_color: '#ffffff' },
      { id: 'd1', type: 'divider', color: '#c9cfdb' },
      {
        id: 'c1',
        type: 'columns',
        columns: [
          { id: 'c1a', blocks: [{ id: 'h2', type: 'heading', level: 3, align: 'left', text: { 'cs-CZ': [{ type: 'text', text: 'Akce' }], en: [{ type: 'text', text: 'Events' }] } }] },
          { id: 'c1b', blocks: [{ id: 'i2', type: 'image', src: 'https://img.example.com/icon.png', alt: { 'cs-CZ': '', en: '' }, width: 64, align: 'left' }, { id: 's1', type: 'spacer', size: 'small' }] },
        ],
      },
      { id: 'f1', type: 'footer', background: '#f2f4f7', note: { 'cs-CZ': [{ type: 'paragraph', children: [{ type: 'text', text: 'Tento e-mail dostáváte, protože jste se přihlásili k odběru.' }] }], en: [{ type: 'paragraph', children: [{ type: 'text', text: 'You receive this e-mail because you subscribed.' }] }] } },
    ],
  }
}

export function context(locale: string, over: Partial<RenderContext> = {}): RenderContext {
  return {
    locale,
    data: { first_name: 'Jana', last_name: 'Nováková', email: 'jana@example.com', confirmed_at: new Date('2026-12-20T10:00:00Z') },
    formatDate: (d) => new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'Europe/Prague' }).format(d),
    footer: {
      notice: locale === 'en' ? 'This is a commercial communication from Example s.r.o.' : 'Toto je obchodní sdělení společnosti Example s.r.o.',
      identity: ['Ukázková 1, 110 00 Praha 1', 'IČO 12345678'],
      preferences: { label: locale === 'en' ? 'Manage subscription' : 'Nastavit odběr', url: 'https://forms.example.cz/v1/public/preferences?token=v1.t.p.s' },
      unsubscribe: { label: locale === 'en' ? 'Unsubscribe' : 'Odhlásit odběr', url: 'https://forms.example.cz/v1/public/preferences?token=v1.t.u.s' },
    },
    ...over,
  }
}
