import type { Translate } from '@crm/i18n-runtime'
import { escapeHtml } from '../../platform/html.js'
import { msg } from '../../platform/problem.js'

// HTML formuláře pro vložení na cizí web a pro hostovanou stránku (ADR-231 bod 1). Funguje bez JavaScriptu, skript ho
// jen doplní o výpočetní výzvu a odeslání přes fetch s CORS. Texty jsou v jazyce formuláře, skript žádné texty nemá.
export type FormView = { key: string; fields: string[]; purposes: { key: string; label: string; description: string; type: string }[] }

export function formHtml(opts: { action: string; view: FormView; t: Translate; token?: string; idPrefix?: string }): string {
  const { t, view } = opts
  const p = opts.idPrefix ?? 'mk'
  const field = (name: string, label: string, type = 'text', extra = '') =>
    `<label for="${p}-${name}">${escapeHtml(label)}<input id="${p}-${name}" type="${type}" name="${name}" maxlength="${name === 'email' ? 254 : 100}"${extra}></label>`
  const purposes = view.purposes
    .map(
      (x, i) => `<div class="choice"><input type="checkbox" id="${p}-p${i}" name="purposes" value="${escapeHtml(x.key)}" aria-describedby="${p}-p${i}d">
<div><label for="${p}-p${i}">${escapeHtml(x.label)}</label><p class="hint" id="${p}-p${i}d">${escapeHtml(x.description)}</p></div></div>`,
    )
    .join('\n')
  return `<form method="post" action="${escapeHtml(opts.action)}" accept-charset="utf-8" data-mk-form="${escapeHtml(view.key)}" data-mk-ok="${escapeHtml(t(msg('public.form.check_email')))}" data-mk-error="${escapeHtml(t(msg('public.form.error')))}">
${field('email', t(msg('public.form.email')), 'email', ' required autocomplete="email"')}
${view.fields.includes('first_name') ? field('first_name', t(msg('public.form.first_name')), 'text', ' autocomplete="given-name"') : ''}
${view.fields.includes('last_name') ? field('last_name', t(msg('public.form.last_name')), 'text', ' autocomplete="family-name"') : ''}
<fieldset><legend>${escapeHtml(t(msg('public.form.purposes')))}</legend>
${purposes}
</fieldset>
<div class="trap" hidden aria-hidden="true"><label for="${p}-website">${escapeHtml(t(msg('public.form.trap')))}<input id="${p}-website" type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
${opts.token ? `<input type="hidden" name="token" value="${escapeHtml(opts.token)}">` : ''}
<div class="actions"><button type="submit">${escapeHtml(t(msg('public.form.submit')))}</button></div>
<p class="status" data-mk-status role="status" aria-live="polite"></p>
</form>`
}

// Skript bez cookies a bez měření. Vyžádá časový token, spočítá výpočetní výzvu ve Web Crypto a odešle JSON s CORS bez
// přihlašovacích údajů. Bez skriptu nebo při chybě výzvy odejde formulář běžně bez JavaScriptu.
export const EMBED_SCRIPT = `(() => {
  'use strict'
  const script = document.currentScript
  const base = new URL(script.src).origin
  const zeros = (h) => { let b = 0; for (const x of h) { if (x === 0) { b += 8; continue } b += Math.clz32(x) - 24; break } return b }
  const solve = async (token, difficulty) => {
    const enc = new TextEncoder()
    for (let n = 0; ; n++) {
      const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(token + ':' + n)))
      if (zeros(h) >= difficulty) return String(n)
      if (n % 2000 === 0) await new Promise((r) => setTimeout(r))
    }
  }
  const init = async (form) => {
    const key = form.getAttribute('data-mk-form')
    let challenge
    try {
      const res = await fetch(base + '/v1/public/forms/' + encodeURIComponent(key) + '/challenge', { credentials: 'omit' })
      if (!res.ok) return
      challenge = await res.json()
    } catch { return }
    const loadedAt = Date.now()
    const work = solve(challenge.token, challenge.pow_difficulty)
    form.addEventListener('submit', async (event) => {
      event.preventDefault()
      const status = form.querySelector('[data-mk-status]')
      const button = form.querySelector('button[type=submit]')
      if (button) button.disabled = true
      try {
        const data = new FormData(form)
        const body = { email: String(data.get('email') || ''), purposes: data.getAll('purposes').map(String), website: String(data.get('website') || ''), token: challenge.token, pow: await work }
        for (const f of ['first_name', 'last_name']) if (data.has(f)) body[f] = String(data.get(f))
        const wait = challenge.min_fill_seconds * 1000 - (Date.now() - loadedAt)
        if (wait > 0) await new Promise((r) => setTimeout(r, wait))
        const res = await fetch(form.action, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        if (status) status.textContent = form.getAttribute(res.ok ? 'data-mk-ok' : 'data-mk-error')
        if (res.ok) form.reset()
      } catch {
        if (status) status.textContent = form.getAttribute('data-mk-error')
      } finally {
        if (button) button.disabled = false
      }
    })
  }
  for (const form of document.querySelectorAll('form[data-mk-form]')) void init(form)
})()
`
