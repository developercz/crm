import type { Translate } from '@crm/i18n-runtime'
import { msg } from '../../platform/problem.js'
import { escapeHtml, page, pageHeaders } from '../../platform/html.js'
import type { HandlerResult } from '../../platform/modules.js'

// Veřejné stránky souhlasů bez cookies, bez měření a bez skriptu (ADR-227, plán oddíl 7).

export const htmlResult = (status: number, locale: string, title: string, body: string): HandlerResult => ({
  status,
  type: 'text/html; charset=utf-8',
  headers: { ...pageHeaders(), 'Content-Language': locale },
  body: page({ lang: locale, title, body }),
})

export function messagePage(status: number, locale: string, t: Translate, titleKey: string, textKey: string, params?: Record<string, unknown>): HandlerResult {
  return htmlResult(status, locale, t(msg(titleKey)), `<p class="status" role="status">${escapeHtml(t(msg(textKey, params)))}</p>`)
}

export function confirmPage(locale: string, t: Translate, token: string): HandlerResult {
  return htmlResult(
    200,
    locale,
    t(msg('public.confirm.title')),
    `<p>${escapeHtml(t(msg('public.confirm.text')))}</p>
<form method="post" action="/v1/public/confirm">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<div class="actions"><button type="submit">${escapeHtml(t(msg('public.confirm.button')))}</button></div>
</form>`,
  )
}

export type PreferenceItem = { key: string; label: string; description: string; checked: boolean }

export function preferencesPage(locale: string, t: Translate, token: string, items: PreferenceItem[], notice: string | null): HandlerResult {
  const choices = items
    .map(
      (i, n) => `<div class="choice"><input type="checkbox" id="p${n}" name="purposes" value="${escapeHtml(i.key)}"${i.checked ? ' checked' : ''} aria-describedby="p${n}d">
<div><label for="p${n}">${escapeHtml(i.label)}</label><p class="hint" id="p${n}d">${escapeHtml(i.description)}</p></div></div>`,
    )
    .join('\n')
  return htmlResult(
    200,
    locale,
    t(msg('public.preferences.title')),
    `${notice ? `<p class="status" role="status">${escapeHtml(notice)}</p>` : ''}
<form method="post" action="/v1/public/preferences">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<fieldset><legend>${escapeHtml(t(msg('public.preferences.legend')))}</legend>
${choices || `<p>${escapeHtml(t(msg('public.preferences.empty')))}</p>`}
</fieldset>
<div class="actions">
<button type="submit" name="action" value="save">${escapeHtml(t(msg('public.preferences.save')))}</button>
<button type="submit" name="action" value="unsubscribe_all" class="secondary">${escapeHtml(t(msg('public.preferences.unsubscribe_all')))}</button>
</div>
</form>`,
  )
}
