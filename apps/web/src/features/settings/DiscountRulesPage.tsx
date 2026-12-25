import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Checkbox, Column, Dialog, FieldError, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Radio, RadioGroup, Row, Select, SelectValue, Table, TableBody, TableHeader, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { DiscountRule, DiscountRuleWrite } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { useDealCurrencies } from '../deals/currencies'
import { Changed } from './ChangedCell'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

type Role = NonNullable<DiscountRule['approver']['role']>
const ROLES: Role[] = ['admin', 'manager', 'sales', 'service', 'readonly', 'bi', 'legal']

// Pravidla schvalování slev (UX 12, ADR-50, ADR-77, ADR-81). Úroveň s podmínkami a schvalovatelem. Prahy částek jsou po měnách
// bez přepočtu kurzem. Podmínku marže vidí a mění jen držitel crm:products:cost, jinak se ukáže jako skrytá a neodešle se.
// Pravidlo s podmínkou marže je neaktivní, dokud není zapnutá funkce margin_rules, a štítek to řekne (ADR-137, threat model T13).
// Prahy musí pokrýt měny politiky allowed_currencies. Pravidlu bez prahu v měně přidané později štítek řekne, že sleva v ní
// vždy vyžaduje schválení úrovně (ADR-181).
export function DiscountRulesPage() {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { featureEnabled } = useSession()
  const marginOn = featureEnabled('margin_rules')
  const { allowed } = useDealCurrencies()
  const missingAmounts = (r: DiscountRule) => (r.min_discount_amounts ? allowed.filter((c) => !r.min_discount_amounts!.some((m) => m.currency === c)) : [])
  const hasMargin = (r: DiscountRule) => r.margin_condition_hidden || (r.max_margin_percent !== null && r.max_margin_percent !== undefined)
  const rules = useQuery({ queryKey: ['discount-rules'], queryFn: () => api.get<{ items: DiscountRule[] }>('/v1/settings/discount-rules') })
  const [edited, setEdited] = useState<DiscountRule | 'new' | null>(null)
  const items = [...(rules.data?.items ?? [])].sort((a, b) => a.level - b.level)
  const conditions = (r: DiscountRule) => {
    const parts: string[] = []
    if (r.min_discount_percent !== null && r.min_discount_percent !== undefined) parts.push(t('discounts.cond_percent', { value: r.min_discount_percent / 100 }))
    if (r.min_discount_amounts?.length) parts.push(t('discounts.cond_amount', { amounts: i18n.list(r.min_discount_amounts.map((m) => i18n.money(m.amount, m.currency)), 'disjunction') }))
    if (r.margin_condition_hidden) parts.push(t('discounts.cond_margin_hidden'))
    else if (r.max_margin_percent !== null && r.max_margin_percent !== undefined) parts.push(t('discounts.cond_margin', { value: r.max_margin_percent / 100 }))
    return parts.join(r.combine === 'all' ? t('discounts.and') : t('discounts.or'))
  }
  const approver = (r: DiscountRule) =>
    r.approver.kind === 'role' ? t('discounts.approver_role', { role: t('roles.role', { role: r.approver.role ?? '' }) }) : t('discounts.approver_manager', { level: r.approver.manager_level ?? 1 })
  return (
    <section aria-labelledby="discounts-title">
      <div className={ui.toolbar}>
        <h2 id="discounts-title">{t('settings.discount_rules')}</h2>
        <Button className={`${ui.button} ${ui.primary}`} onPress={() => setEdited('new')}>
          {t('discounts.create')}
        </Button>
      </div>
      <p className={ui.hint}>{t('discounts.intro')}</p>
      {rules.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : rules.error ? (
        <ProblemAlert error={rules.error} />
      ) : !items.length ? (
        <EmptyState text={t('discounts.empty')} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="discounts-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('discounts.level')}</Column>
              <Column>{t('discounts.conditions')}</Column>
              <Column>{t('discounts.approver')}</Column>
              <Column>{t('discounts.sla')}</Column>
              <Column>{t('common.status')}</Column>
              <Column>{t('mail.changed')}</Column>
              <Column>{t('attachments.field_actions')}</Column>
            </TableHeader>
            <TableBody items={items} dependencies={[i18n.locale, marginOn, allowed]}>
              {(r) => (
                <Row id={r.id}>
                  <Cell>{t('discounts.level_n', { level: r.level })}</Cell>
                  <Cell>
                    {conditions(r)}
                    {hasMargin(r) && !marginOn ? <span className={ui.badge}> {t('discounts.margin_inactive')}</span> : null}
                    {missingAmounts(r).length ? <span className={ui.badge}> {t('discounts.amount_missing', { currencies: i18n.list(missingAmounts(r)) })}</span> : null}
                  </Cell>
                  <Cell>{approver(r)}</Cell>
                  <Cell>{r.sla_hours ? t('discounts.sla_hours', { hours: r.sla_hours }) : '—'}</Cell>
                  <Cell>{r.active ? t('reason_codes.active') : t('reason_codes.inactive')}</Cell>
                  <Cell>
                    <Changed by={r.changed_by} at={r.changed_at} />
                  </Cell>
                  <Cell>
                    <Button className={ui.button} onPress={() => setEdited(r)} aria-label={t('discounts.edit_named', { level: r.level })}>
                      {t('common.edit')}
                    </Button>
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {edited ? <RuleDialog rule={edited === 'new' ? null : edited} onClose={() => setEdited(null)} /> : null}
    </section>
  )
}


function RuleDialog({ rule, onClose }: { rule: DiscountRule | null; onClose(): void }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { can } = useSession()
  const queryClient = useQueryClient()
  const canMargin = can('crm:products:cost')
  // Měny politiky v jejím pořadí a za nimi měny, pro které pravidlo práh už má, i když v politice nejsou. Ty platí
  // pro obchody v odebrané měně a vyplňovat je není povinné.
  const { allowed } = useDealCurrencies()
  const kept = (rule?.min_discount_amounts ?? []).map((m) => m.currency).filter((c) => !allowed.includes(c))
  const currencies = [...allowed, ...kept]
  const [kind, setKind] = useState<'manager_level' | 'role'>(rule?.approver.kind ?? 'manager_level')
  const [role, setRole] = useState<Role>(rule?.approver.role ?? 'manager')
  const [combine, setCombine] = useState<'any' | 'all'>(rule?.combine ?? 'any')
  const [active, setActive] = useState(rule?.active ?? true)
  const [formError, setFormError] = useState<string | null>(null)
  const idempotencyKey = useRef(crypto.randomUUID())
  const save = useMutation({
    mutationFn: (body: DiscountRuleWrite) =>
      rule ? api.put<DiscountRule>(`/v1/settings/discount-rules/${rule.id}`, body, { ifMatch: rule.version ?? 1 }) : api.post<DiscountRule>('/v1/settings/discount-rules', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async () => {
      idempotencyKey.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['discount-rules'] })
      onClose()
    },
  })
  // Procento v zápisu jazyka uživatele (12,5 v češtině, 12.5 v angličtině), nejvýš na dvě desetinná místa.
  const percentText = (v: number | null | undefined) => (v === null || v === undefined ? '' : i18n.decimalInput(v))
  const parsePercent = (v: string): number | null | 'invalid' => {
    if (!v.trim()) return null
    const s = i18n.parseDecimal(v, { maxFraction: 2 })
    return s !== null && Number(s) <= 100 ? Number(s) : 'invalid'
  }
  const amountOf = (currency: string) => rule?.min_discount_amounts?.find((m) => m.currency === currency)
  const submit = (data: FormData) => {
    setFormError(null)
    const percent = parsePercent(String(data.get('percent') ?? ''))
    const margin = canMargin ? parsePercent(String(data.get('margin') ?? '')) : null
    const amounts = currencies.map((c) => ({ currency: c, raw: String(data.get(`amount_${c}`) ?? '').trim() }))
    const filled = amounts.filter((a) => a.raw)
    if (percent === 'invalid' || margin === 'invalid') return setFormError(t('discounts.percent_invalid'))
    // Práh částky musí pokrýt všechny měny politiky, jinak by sleva v měně bez prahu vždy vyžadovala schválení (ADR-77, ADR-181).
    const missing = allowed.filter((c) => !filled.some((a) => a.currency === c))
    if (filled.length && missing.length) return setFormError(t('discounts.amounts_all_currencies', { currencies: i18n.list(missing) }))
    const parsed = filled.map((a) => ({ amount: i18n.parseAmount(a.raw), currency: a.currency }))
    if (parsed.some((a) => a.amount === null)) return setFormError(t('deals.amount_invalid'))
    const hasMargin = canMargin ? margin !== null : !!rule?.margin_condition_hidden
    if (percent === null && !parsed.length && !hasMargin) return setFormError(t('discounts.need_condition'))
    const sla = String(data.get('sla') ?? '').trim()
    save.mutate({
      level: Number(data.get('level')),
      combine,
      min_discount_percent: percent,
      min_discount_amounts: parsed.length ? (parsed as DiscountRuleWrite['min_discount_amounts']) : null,
      // Bez crm:products:cost se pole vynechá a existující maržová podmínka zůstane beze změny (ADR-81).
      ...(canMargin ? { max_margin_percent: margin as number | null } : {}),
      approver: kind === 'role' ? { kind, role } : { kind, manager_level: Number(data.get('manager_level') || 1) },
      sla_hours: sla ? Number(sla) : null,
      active,
    })
  }
  const fieldErrors = save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{rule ? t('discounts.edit_title', { level: rule.level }) : t('discounts.create')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              submit(new FormData(e.currentTarget))
            }}
          >
            {formError ? (
              <p role="alert" className={ui.alert}>
                {formError}
              </p>
            ) : null}
            {save.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={save.error} listErrors /> : null}
            <TextField name="level" isRequired defaultValue={String(rule?.level ?? 1)} className={ui.field} validate={(v) => (/^[1-5]$/.test(v) ? null : t('discounts.level_invalid'))} autoFocus>
              <Label>{t('discounts.level')}</Label>
              <Input inputMode="numeric" />
              <FieldError className={ui.fieldError} />
            </TextField>
            <TextField name="percent" defaultValue={percentText(rule?.min_discount_percent)} className={ui.field}>
              <Label>{t('discounts.field_percent')}</Label>
              <Input inputMode="decimal" />
            </TextField>
            {currencies.map((c) => (
              <TextField key={c} name={`amount_${c}`} defaultValue={amountOf(c) ? i18n.decimalInput(amountOf(c)!.amount) : ''} className={ui.field}>
                <Label>{kept.includes(c) ? t('discounts.field_amount_removed', { currency: c }) : t('discounts.field_amount', { currency: c })}</Label>
                <Input inputMode="decimal" />
              </TextField>
            ))}
            {canMargin ? (
              <TextField name="margin" defaultValue={percentText(rule?.max_margin_percent)} className={ui.field}>
                <Label>{t('discounts.field_margin')}</Label>
                <Input inputMode="decimal" />
                <span className={ui.hint}>{t('discounts.margin_hint')}</span>
              </TextField>
            ) : rule?.margin_condition_hidden ? (
              <p className={ui.hint}>{t('discounts.margin_hidden_hint')}</p>
            ) : null}
            <RadioGroup className={ui.field} value={combine} onChange={(v) => setCombine(v as 'any' | 'all')}>
              <Label>{t('discounts.combine')}</Label>
              <Radio value="any" className={ui.radio}>
                {t('discounts.combine_any')}
              </Radio>
              <Radio value="all" className={ui.radio}>
                {t('discounts.combine_all')}
              </Radio>
            </RadioGroup>
            <RadioGroup className={ui.field} value={kind} onChange={(v) => setKind(v as 'manager_level' | 'role')}>
              <Label>{t('discounts.approver')}</Label>
              <Radio value="manager_level" className={ui.radio}>
                {t('discounts.kind_manager')}
              </Radio>
              <Radio value="role" className={ui.radio}>
                {t('discounts.kind_role')}
              </Radio>
            </RadioGroup>
            {kind === 'manager_level' ? (
              <TextField name="manager_level" isRequired defaultValue={String(rule?.approver.manager_level ?? 1)} className={ui.field} validate={(v) => (/^[1-9]$/.test(v) ? null : t('discounts.level_invalid'))}>
                <Label>{t('discounts.field_manager_level')}</Label>
                <Input inputMode="numeric" />
                <span className={ui.hint}>{t('discounts.manager_level_hint')}</span>
                <FieldError className={ui.fieldError} />
              </TextField>
            ) : (
              <Select selectedKey={role} onSelectionChange={(k) => setRole(k as Role)} className={ui.field}>
                <Label>{t('discounts.field_role')}</Label>
                <Button>
                  <SelectValue />
                </Button>
                <Popover className={ui.popover}>
                  <ListBox className={ui.listBox}>
                    {ROLES.map((r) => (
                      <ListBoxItem key={r} id={r} className={ui.option}>
                        {t('roles.role', { role: r })}
                      </ListBoxItem>
                    ))}
                  </ListBox>
                </Popover>
              </Select>
            )}
            <TextField name="sla" defaultValue={rule?.sla_hours ? String(rule.sla_hours) : ''} className={ui.field} validate={(v) => (!v || /^[1-9]\d*$/.test(v) ? null : t('discounts.sla_invalid'))}>
              <Label>{t('discounts.field_sla')}</Label>
              <Input inputMode="numeric" />
              <FieldError className={ui.fieldError} />
            </TextField>
            <Checkbox isSelected={active} onChange={setActive} className={ui.checkbox}>
              {t('reason_codes.active')}
            </Checkbox>
            <p className={ui.hint}>{t('discounts.running_hint')}</p>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending}>
                {t('common.save')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
