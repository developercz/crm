import { createHash } from 'node:crypto'

// Veřejné stránky (formulář, potvrzení, centrum preferencí) jako statické HTML bez cookies a bez měření (ADR-227, ADR-231).
// Vzhled je vlastní a jednoduchý. Styl je vložený a CSP ho povoluje jen podle otisku, skript jen z vlastního původu.

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const STYLE = `
:root{color-scheme:light;--ink:#1d2433;--muted:#4a5468;--line:#c9cfdb;--accent:#0b5d4b;--accent-ink:#fff;--bg:#f6f7f9;--card:#fff;--err:#9b1c1c}
*{box-sizing:border-box}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--bg)}
main{max-width:34rem;margin:0 auto;padding:2rem 1rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:.75rem;padding:1.5rem}
h1{font-size:1.5rem;line-height:1.25;margin:0 0 1rem}
p{margin:0 0 1rem}
label{display:block;margin:0 0 .75rem}
input[type=email],input[type=text]{display:block;width:100%;margin-top:.25rem;padding:.6rem .7rem;border:1px solid var(--muted);border-radius:.4rem;font:inherit}
fieldset{border:1px solid var(--line);border-radius:.5rem;margin:0 0 1rem;padding:.75rem 1rem}
legend{padding:0 .25rem;font-weight:600}
.choice{display:flex;gap:.6rem;align-items:flex-start}
.choice input{margin-top:.3rem;width:1.1rem;height:1.1rem}
.hint{color:var(--muted);font-size:.9rem;margin:.1rem 0 0}
button{font:inherit;padding:.65rem 1.1rem;border-radius:.4rem;border:2px solid var(--accent);background:var(--accent);color:var(--accent-ink);cursor:pointer}
button.secondary{background:transparent;color:var(--accent)}
button:focus-visible,input:focus-visible{outline:3px solid #f2b705;outline-offset:2px}
.actions{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:1rem}
.error{color:var(--err);font-weight:600}
.status{margin-top:1rem}
.trap{display:none}
footer{color:var(--muted);font-size:.85rem;margin-top:1.5rem}
`

const STYLE_HASH = createHash('sha256').update(STYLE).digest('base64')

// Bezpečnostní hlavičky veřejných stránek. Bez cookies, bez referreru a bez vkládání do rámců.
export function pageHeaders(): Record<string, string> {
  return {
    'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  }
}

export function page(opts: { lang: string; title: string; body: string; script?: string }): string {
  return `<!doctype html>
<html lang="${escapeHtml(opts.lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(opts.title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main><div class="card">
<h1>${escapeHtml(opts.title)}</h1>
${opts.body}
</div></main>
${opts.script ? `<script src="${escapeHtml(opts.script)}" defer></script>` : ''}
</body>
</html>`
}
