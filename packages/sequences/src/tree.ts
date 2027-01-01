import type { BranchStep, Definition, Step } from './model.js'

// Průchod stromem kroků pro engine, kontrolu i editor. Cesta kroku má stejný tvar jako cesta chyby API (steps.2.then.0).

export type Located = { step: Step; path: string; depth: number; list: Step[]; index: number; parent: { step: BranchStep; branch: 'then' | 'else' } | null }

// Kroky v pořadí průchodu do hloubky, větev před svými seznamy then a else.
export function walk(def: Pick<Definition, 'steps'>, prefix = 'steps'): Located[] {
  const out: Located[] = []
  const visit = (list: Step[], path: string, depth: number, parent: Located['parent']) => {
    list.forEach((step, index) => {
      const here = `${path}.${index}`
      out.push({ step, path: here, depth, list, index, parent })
      if (step.kind === 'branch') {
        visit(Array.isArray(step.then) ? step.then : [], `${here}.then`, depth + 1, { step, branch: 'then' })
        visit(Array.isArray(step.else) ? step.else : [], `${here}.else`, depth + 1, { step, branch: 'else' })
      }
    })
  }
  visit(Array.isArray(def.steps) ? def.steps : [], prefix, 0, null)
  return out
}

export function locate(def: Pick<Definition, 'steps'>, id: string): Located | null {
  return walk(def).find((l) => l.step.id === id) ?? null
}

export const firstStepId = (def: Pick<Definition, 'steps'>): string | null => def.steps[0]?.id ?? null

// Krok, kterým běh pokračuje po dokončení kroku id: další krok ve stejném seznamu, na konci seznamu větve krok za
// větví, na konci kořene null (konec řady).
export function nextAfter(def: Pick<Definition, 'steps'>, id: string): string | null {
  const all = walk(def)
  let at = all.find((l) => l.step.id === id) ?? null
  while (at) {
    const sibling = at.list[at.index + 1]
    if (sibling) return sibling.id
    if (!at.parent) return null
    const parentId = at.parent.step.id
    at = all.find((l) => l.step.id === parentId) ?? null
  }
  return null
}

// Krok po rozhodnutí větve: první krok zvoleného seznamu, prázdný seznam pokračuje krokem za větví.
export function branchTarget(def: Pick<Definition, 'steps'>, branch: BranchStep, which: 'then' | 'else'): string | null {
  return branch[which][0]?.id ?? nextAfter(def, branch.id)
}

export const countSteps = (def: Pick<Definition, 'steps'>) => walk(def).length
