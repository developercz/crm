// Chyby bez osobních údajů (ADR-128, ADR-142). Text výjimky i detail chyby Postgresu mohou nést hodnoty řádku,
// proto se do databáze ukládá jen typ, kód a identifikátor korelace a do logu jen to, co vrátí logError.

const SQLSTATE = /^[0-9A-Z]{5}$/
const CODE = /^[A-Za-z0-9_.-]{1,64}$/

// Tvar platform.inbox.last_error: typ, kód a id pokusu oddělené dvojtečkou, nebo samotný kód (například module_disabled).
// Jen písmena, číslice, tečka, podtržítko, dvojtečka a pomlčka, nejvýš 200 znaků. Stejný výraz hlídá omezení CHECK
// v databázi po vydání 2 (docs/provoz/technicka-uloziste.md).
export const INBOX_ERROR_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/

function isDatabaseError(e: { code?: unknown }): boolean {
  return typeof e.code === 'string' && SQLSTATE.test(e.code)
}

// Kód chyby: SQLSTATE nebo vlastnost code ve tvaru kódu, jinak náhradní kód. Text výjimky se nepoužije.
export function errorCode(e: unknown, fallback = 'module_error'): string {
  const code = (e as { code?: unknown } | null)?.code
  return typeof code === 'string' && CODE.test(code) ? code : fallback
}

// Typ chyby: DatabaseError u chyby Postgresu, jinak název třídy ve tvaru kódu.
export function errorType(e: unknown): string {
  const err = (e ?? {}) as { name?: unknown; code?: unknown }
  if (isDatabaseError(err)) return 'DatabaseError'
  return typeof err.name === 'string' && CODE.test(err.name) ? err.name : 'Error'
}

// Hodnota last_error pro chybu odběratele (ADR-142). attemptId je id pokusu, pod kterým je chyba v logu.
export function inboxError(e: unknown, attemptId: string): string {
  const value = `${errorType(e)}:${errorCode(e, 'handler_error')}:${attemptId}`
  if (!INBOX_ERROR_PATTERN.test(value)) throw new Error('id pokusu nemá tvar kódu')
  return value
}

// Chyba v logu bez osobních údajů (ADR-128). Chyba Postgresu nese hodnoty řádku v detail, where i v textu zprávy,
// proto se z ní loguje jen kód SQLSTATE a jména objektů. Ostatní chyby mají zprávu a zásobník z kódu aplikace.
export function logError(err: unknown): { type: string; message: string; stack: string; [key: string]: unknown } {
  const e = (err ?? {}) as { name?: string; message?: string; stack?: string; code?: unknown; constraint?: string; table?: string; column?: string; schema?: string; routine?: string }
  if (isDatabaseError(e)) {
    // První řádek zásobníku opakuje zprávu, zůstanou jen místa v kódu.
    const frames = (e.stack ?? '').split('\n').filter((l) => l.trimStart().startsWith('at ')).join('\n')
    return { type: 'DatabaseError', message: `SQLSTATE ${e.code}`, stack: frames, code: e.code, schema: e.schema, table: e.table, column: e.column, constraint: e.constraint, routine: e.routine }
  }
  return { type: e.name ?? typeof err, message: e.message ?? '', stack: e.stack ?? '', ...(typeof e.code === 'string' ? { code: e.code } : {}) }
}
