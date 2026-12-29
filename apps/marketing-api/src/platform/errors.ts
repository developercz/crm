// Chyba v logu bez osobních údajů (ADR-128, ADR-142, stejné pravidlo jako logError v CRM). Chyba Postgresu nese hodnoty
// řádku v detail i v textu zprávy, proto se z ní loguje jen kód SQLSTATE a jména objektů.
const SQLSTATE = /^[0-9A-Z]{5}$/

export function logError(err: unknown): { type: string; message: string; stack: string; [key: string]: unknown } {
  const e = (err ?? {}) as { name?: string; message?: string; stack?: string; code?: unknown; constraint?: string; table?: string; schema?: string }
  if (typeof e.code === 'string' && SQLSTATE.test(e.code)) {
    const frames = (e.stack ?? '').split('\n').filter((l) => l.trimStart().startsWith('at ')).join('\n')
    return { type: 'DatabaseError', message: `SQLSTATE ${e.code}`, stack: frames, code: e.code, schema: e.schema, table: e.table, constraint: e.constraint }
  }
  return { type: e.name ?? typeof err, message: e.message ?? '', stack: e.stack ?? '', ...(typeof e.code === 'string' ? { code: e.code } : {}) }
}
