import type { ProcessDefinitionWrite } from '../../api/types'

export type DefStage = NonNullable<ProcessDefinitionWrite['stages']>[number] & { key: string }
export type DefIssue = 'no_stages' | 'empty_name' | 'last_without_outcome' | 'last_not_completed' | 'signature_not_allowed' | 'signature_twice' | 'signature_first' | 'no_parent' | 'queue_outside_roles'

// Pravidla ProcessDefinitionWrite a StageCompletion (ADR-54, ADR-63, ADR-72, ADR-175). Editor je hlídá hned, API je kontroluje
// znovu včetně oprávnění rolí, která editor nezná.
export function definitionIssues(type: string, stages: DefStage[], attachableTo: string[], resolverRoles: readonly string[] = []): DefIssue[] {
  const issues = new Set<DefIssue>()
  if (!stages.length) issues.add('no_stages')
  if (!attachableTo.length) issues.add('no_parent')
  if (stages.some((s) => !s.name.trim())) issues.add('empty_name')
  const last = stages.at(-1)
  if (last && (last.terminal_outcome ?? 'none') === 'none') issues.add('last_without_outcome')
  if (last && (type === 'presales' || type === 'legal_review') && last.terminal_outcome !== 'completed') issues.add('last_not_completed')
  const signatures = stages.filter((s) => s.completion === 'signature')
  if (signatures.length && type !== 'legal_review') issues.add('signature_not_allowed')
  if (signatures.length > 1) issues.add('signature_twice')
  if (stages[0]?.completion === 'signature') issues.add('signature_first')
  if (resolverRoles.length && stages.some((s) => s.assignee_role && !resolverRoles.includes(s.assignee_role))) issues.add('queue_outside_roles')
  return [...issues]
}
