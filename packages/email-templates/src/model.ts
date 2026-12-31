// Model šablony e-mailu Marketingu (ADR-258). Šablona je strom bloků v JSON, ne HTML. Text je omezený rich text jako
// uzly (odstavec, seznam, text s tučným a kurzívou, odkaz, proměnná), takže API nikdy nečte HTML od uživatele
// a vykreslovač skládá HTML jen z vlastních značek (ADR-259). Stejné typy používá API, web i budoucí odesílání kampaní.

import type { Condition } from '@crm/conditions'

export type Locale = string
// Hodnota po jazycích varianty. Klíče jsou přesně jazyky šablony (TemplateContent.locales).
export type Localized<T> = Record<Locale, T>

// Proměnné jsou jen zástupné symboly s pevným formátem podle typu a jazyka, bez podmínek a smyček (ADR-226 bod 6).
export const VARIABLES = {
  first_name: { type: 'text' },
  last_name: { type: 'text' },
  email: { type: 'text' },
  confirmed_at: { type: 'date' },
} as const
export type VariableName = keyof typeof VARIABLES
export const VARIABLE_NAMES = Object.keys(VARIABLES) as VariableName[]

// Proměnná z atributu odběratele attr.<klíč> (ADR-283). Smí jen atribut s účelem personalizace (ADR-266 bod 3), seznam
// atributů předává volající do kontroly. Logická hodnota do textu nepatří, slouží jen podmínce viditelnosti bloku.
export type AttributeVariable = `attr.${string}`
export const ATTRIBUTE_VARIABLE_PATTERN = /^attr\.[a-z][a-z0-9_]{1,39}$/
export const ATTRIBUTE_TYPES = ['string', 'number', 'boolean', 'date', 'datetime', 'string_list'] as const
export type AttributeType = (typeof ATTRIBUTE_TYPES)[number]
export const TEXT_ATTRIBUTE_TYPES: readonly AttributeType[] = ['string', 'number', 'date', 'datetime', 'string_list']
export type AttributeInfo = { key: string; type: AttributeType }

export type TextNode = { type: 'text'; text: string; bold?: boolean; italic?: boolean }
export type VarNode = { type: 'var'; name: VariableName | AttributeVariable; fallback?: string }
export type LinkNode = { type: 'link'; href: string; children: (TextNode | VarNode)[] }
export type Inline = TextNode | VarNode | LinkNode
// Předmět a nadpis: jen text a proměnné, bez odkazů. Předmět navíc bez tučného a kurzívy.
export type PlainInline = TextNode | VarNode
export type Paragraph = { type: 'paragraph'; children: Inline[] }
export type ListNode = { type: 'list'; ordered: boolean; items: Inline[][] }
export type RichText = (Paragraph | ListNode)[]

export const ALIGNS = ['left', 'center', 'right'] as const
export type Align = (typeof ALIGNS)[number]
export const PADDINGS = ['none', 'small', 'medium', 'large'] as const
export type Padding = (typeof PADDINGS)[number]
export const SPACER_SIZES = ['small', 'medium', 'large'] as const
export const FONTS = ['sans', 'serif'] as const

// Vlastnosti vzhledu bloku nahrazují samostatnou sekci: pozadí a odsazení má každý blok v kořeni i ve sloupci.
// visible_if je podmínka jazyka @crm/conditions nad atributy odběratele s účelem personalizace (ADR-283). Blok se
// vykreslí jen příjemci, který ji splní. Patička podmínku nemá, je povinná pro každou zprávu.
type Box = { id: string; background?: string; padding?: Padding; visible_if?: Condition }

export type HeadingBlock = Box & { type: 'heading'; level: 1 | 2 | 3; align: Align; text: Localized<PlainInline[]> }
export type TextBlock = Box & { type: 'text'; align: Align; content: Localized<RichText> }
export type ImageBlock = Box & { type: 'image'; src: string; alt: Localized<string>; width: number; align: Align; href?: string }
export type ButtonBlock = Box & { type: 'button'; label: Localized<string>; href: Localized<string>; align: Align; color: string; text_color: string }
export type DividerBlock = Box & { type: 'divider'; color: string }
export type SpacerBlock = { id: string; type: 'spacer'; size: (typeof SPACER_SIZES)[number]; visible_if?: Condition }
export type ContentBlock = HeadingBlock | TextBlock | ImageBlock | ButtonBlock | DividerBlock | SpacerBlock
export type Column = { id: string; blocks: ContentBlock[] }
export type ColumnsBlock = Box & { type: 'columns'; columns: Column[] }
// Patička obchodního sdělení s povinnými prvky (označení, odesílatel, odhlášení, centrum preferencí). Je v každé šabloně
// právě jednou jako poslední blok kořene. Povinné texty doplní vykreslení z balíčků textů, uživatel přidá jen poznámku.
export type FooterBlock = Omit<Box, 'visible_if'> & { type: 'footer'; note?: Localized<RichText> }
export type Block = ContentBlock | ColumnsBlock | FooterBlock

export type Theme = { font: (typeof FONTS)[number]; text_color: string; background: string; content_background: string; link_color: string }

export type TemplateContent = {
  locales: Locale[]
  default_locale: Locale
  subject: Localized<PlainInline[]>
  preheader: Localized<string>
  theme: Theme
  blocks: Block[]
}

export const CONTENT_BLOCK_TYPES = ['heading', 'text', 'image', 'button', 'divider', 'spacer'] as const
export const ROOT_BLOCK_TYPES = [...CONTENT_BLOCK_TYPES, 'columns', 'footer'] as const

export const DEFAULT_THEME: Theme = { font: 'sans', text_color: '#1d2433', background: '#f2f4f7', content_background: '#ffffff', link_color: '#0b5d4b' }

// Limity, které se nemění bez nové verze kontraktu. Limity, které určuje provoz (počet bloků, domény obrázků), jsou
// politiky tenanta a předávají se do kontroly zvenku.
export const LIMITS = {
  locales: 10,
  rootBlocks: 100,
  columnBlocks: 20,
  inlineNodes: 200,
  richBlocks: 50,
  listItems: 50,
  text: 5000,
  subjectText: 200,
  preheader: 200,
  fallback: 200,
  alt: 300,
  buttonLabel: 80,
  url: 2000,
  imageWidthMin: 16,
  imageWidthMax: 600,
} as const

export const ID_PATTERN = /^[a-z0-9]{1,24}$/
export const COLOR_PATTERN = /^#[0-9a-f]{6}$/
export const LOCALE_PATTERN = /^[a-z]{2,3}(-[A-Z]{2})?$/
