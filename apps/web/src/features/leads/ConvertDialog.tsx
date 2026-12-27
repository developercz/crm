import { useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Checkbox, Dialog, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Radio, RadioGroup, Select, SelectValue, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Lead, LeadConvert, Page, ProcessInstance } from '../../api/types'
import { usePipelines } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { AccountPicker, ContactPicker } from '../../components/fields'
import { useDealCurrencies } from '../deals/currencies'
import ui from '../../components/ui.module.css'
import styles from './Lead.module.css'
import { useFieldLabels } from '../layouts/labels'

type Choice = 'new' | 'existing'
const TEAM_PIPELINE = 'team'

// Průvodce konverzí leadu o třech krocích: firma, kontakt, obchod (UX 6.3). Kroky bez oprávnění k vytvoření
// nabídnou jen existující záznam. Poslední krok ukáže, které podprocesy se přenesou a které se zruší (ADR-66, ADR-73).
export function ConvertDialog({ lead, policy, onClose }: { lead: Lead; policy: string; onClose(): void }) {
  const t = useT()
  const i18n = useI18n()
  const { locale } = i18n
  const api = useApi()
  const { can } = useSession()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { pipelines } = usePipelines()
  const canNewAccount = can('crm:accounts:write') && !!lead.company_name
  const canNewContact = can('crm:contacts:write')
  const canDeal = can('crm:deals:write')
  const [step, setStep] = useState(1)
  const [accountChoice, setAccountChoice] = useState<Choice>(canNewAccount ? 'new' : 'existing')
  const [accountId, setAccountId] = useState<string | null>(null)
  const [contactChoice, setContactChoice] = useState<Choice>(canNewContact ? 'new' : 'existing')
  const [contactId, setContactId] = useState<string | null>(null)
  const [createDeal, setCreateDeal] = useState(canDeal)
  const [pipelineId, setPipelineId] = useState<string>(TEAM_PIPELINE)
  const [dealName, setDealName] = useState(lead.company_name ?? lead.last_name ?? '')
  const [amount, setAmount] = useState('')
  // Měny z politiky allowed_currencies, bez volby výchozí měna nového obchodu (ADR-181).
  const currencies = useDealCurrencies()
  const [chosenCurrency, setCurrency] = useState<string | null>(null)
  const currency = chosenCurrency ?? currencies.defaultCurrency
  const processes = useQuery({
    queryKey: ['processes', 'lead', lead.id],
    enabled: can('crm:processes:read'),
    queryFn: () => api.get<Page<ProcessInstance>>('/v1/processes', { parent_type: 'lead', parent_id: lead.id, limit: 50 }),
  })
  const idempotencyKey = useRef(crypto.randomUUID())
  // Hodnoty vlastních polí, které cílová pole při přenosu podle mapování nepřijala (ADR-203). Dialog je ukáže před odchodem.
  const [notTransferred, setNotTransferred] = useState<{ fields: string[]; to: string } | null>(null)
  const labels = { account: useFieldLabels('account'), contact: useFieldLabels('contact'), deal: useFieldLabels('deal') }
  const convert = useMutation({
    mutationFn: (body: LeadConvert) =>
      api.post<{ lead: Lead; account_id: string; contact_id: string; deal_id?: string | null; custom_fields_not_transferred?: { entity: 'account' | 'contact' | 'deal'; key: string }[] }>(`/v1/leads/${lead.id}/convert`, body, { idempotencyKey: idempotencyKey.current, ifMatch: lead.version }),
    onSuccess: async (r) => {
      idempotencyKey.current = crypto.randomUUID()
      queryClient.setQueryData(['lead', lead.id], r.lead)
      for (const k of [['leads'], ['accounts'], ['contacts'], ['deals']]) await queryClient.invalidateQueries({ queryKey: k })
      const to = r.deal_id ? `/deals/${r.deal_id}` : `/accounts/${r.account_id}`
      const skipped = r.custom_fields_not_transferred ?? []
      if (skipped.length) {
        setNotTransferred({ to, fields: skipped.map((n) => `${t('conversion_mapping.target', { entity: n.entity })}: ${labels[n.entity].label(`custom.${n.key}`)}`) })
        return
      }
      onClose()
      navigate(to)
    },
  })
  const parsedAmount = amount.trim() ? i18n.parseAmount(amount) : null
  const stepValid = step === 1 ? accountChoice === 'new' || !!accountId : step === 2 ? contactChoice === 'new' || !!contactId : !createDeal || !amount.trim() || parsedAmount !== null
  const submit = () =>
    convert.mutate({
      ...(accountChoice === 'existing' && accountId ? { account_id: accountId } : {}),
      ...(contactChoice === 'existing' && contactId ? { contact_id: contactId } : {}),
      create_deal: createDeal,
      ...(createDeal && dealName.trim() ? { deal_name: dealName.trim() } : {}),
      ...(createDeal && parsedAmount ? { deal_amount: { amount: parsedAmount, currency } } : {}),
      ...(createDeal && pipelineId !== TEAM_PIPELINE ? { pipeline_id: pipelineId } : {}),
    })
  const items = processes.data?.items ?? []
  const active = items.filter((p) => p.status === 'active')

  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('leads.convert_title')}</Heading>
          {notTransferred ? (
            <>
              <p role="status">{t('leads.not_transferred', { fields: i18n.list(notTransferred.fields) })}</p>
              <div className={ui.actions}>
                <Button
                  className={`${ui.button} ${ui.primary}`}
                  autoFocus
                  onPress={() => {
                    onClose()
                    navigate(notTransferred.to)
                  }}
                >
                  {t('common.continue')}
                </Button>
              </div>
            </>
          ) : (
            <>
          {/* Změna kroku se oznámí čtečce, fokus zůstává na tlačítku Další (WCAG 4.1.3). */}
          <p className={ui.hint} role="status">
            {t('leads.convert_step', { step, total: 3 })}
          </p>
          <ProblemAlert error={convert.error} listErrors />
          {step === 1 ? (
            <RadioGroup className={ui.field} value={accountChoice} onChange={(v) => setAccountChoice(v as Choice)}>
              <Label>{t('leads.convert_account')}</Label>
              <Radio value="new" className={styles.radio} isDisabled={!canNewAccount}>
                {lead.company_name ? t('leads.convert_new_account', { name: lead.company_name }) : t('leads.convert_new_account_missing')}
              </Radio>
              <Radio value="existing" className={styles.radio}>
                {t('leads.convert_existing_account')}
              </Radio>
              {accountChoice === 'existing' ? <AccountPicker value={accountId} onChange={setAccountId} /> : null}
            </RadioGroup>
          ) : null}
          {step === 2 ? (
            <RadioGroup className={ui.field} value={contactChoice} onChange={(v) => setContactChoice(v as Choice)}>
              <Label>{t('leads.convert_contact')}</Label>
              <Radio value="new" className={styles.radio} isDisabled={!canNewContact}>
                {t('leads.convert_new_contact')}
              </Radio>
              <Radio value="existing" className={styles.radio}>
                {t('leads.convert_existing_contact')}
              </Radio>
              {contactChoice === 'existing' ? <ContactPicker value={contactId} onChange={setContactId} accountId={accountChoice === 'existing' ? accountId : null} /> : null}
            </RadioGroup>
          ) : null}
          {step === 3 ? (
            <>
              <Checkbox className={styles.checkbox} isSelected={createDeal} onChange={setCreateDeal} isDisabled={!canDeal}>
                {t('leads.convert_create_deal')}
              </Checkbox>
              {createDeal ? (
                <>
                  <TextField className={ui.field} value={dealName} onChange={setDealName} maxLength={200}>
                    <Label>{t('deals.field_name')}</Label>
                    <Input />
                  </TextField>
                  <Select className={ui.field} selectedKey={pipelineId} onSelectionChange={(k) => setPipelineId(String(k))}>
                    <Label>{t('deals.field_pipeline')}</Label>
                    <Button>
                      <SelectValue />
                    </Button>
                    <Popover className={ui.popover}>
                      <ListBox className={ui.listBox}>
                        <ListBoxItem id={TEAM_PIPELINE} className={ui.option}>
                          {t('leads.team_pipeline')}
                        </ListBoxItem>
                        {pipelines.map((p) => (
                          <ListBoxItem key={p.id} id={p.id} className={ui.option}>
                            {localized(p.name, p.name_translations, locale)}
                          </ListBoxItem>
                        ))}
                      </ListBox>
                    </Popover>
                  </Select>
                  <TextField className={ui.field} value={amount} onChange={setAmount} isInvalid={!!amount.trim() && parsedAmount === null}>
                    <Label>{t('leads.convert_amount')}</Label>
                    <Input inputMode="decimal" />
                  </TextField>
                  <Select className={ui.field} selectedKey={currency} onSelectionChange={(k) => setCurrency(String(k))}>
                    <Label>{t('deals.field_currency')}</Label>
                    <Button>
                      <SelectValue />
                    </Button>
                    <Popover className={ui.popover}>
                      <ListBox className={ui.listBox}>
                        {currencies.allowed.map((c) => (
                          <ListBoxItem key={c} id={c} textValue={`${c} ${i18n.currencyName(c)}`} className={ui.option}>
                            {c}
                          </ListBoxItem>
                        ))}
                      </ListBox>
                    </Popover>
                  </Select>
                </>
              ) : null}
              <section aria-labelledby="convert-processes">
                <h3 id="convert-processes">{t('leads.convert_processes')}</h3>
                {items.length === 0 ? (
                  <p className={ui.hint}>{t('leads.convert_no_processes')}</p>
                ) : (
                  <ul>
                    {items.map((p) => (
                      <li key={p.id}>
                        {t('deals.gate_type', { type: p.type })}:{' '}
                        {createDeal
                          ? t('leads.process_transfer')
                          : p.status === 'active'
                            ? policy === 'block'
                              ? t('leads.process_blocks')
                              : t('leads.process_cancel')
                            : t('leads.process_stays')}
                      </li>
                    ))}
                  </ul>
                )}
                {!createDeal && active.length && policy === 'block' ? <p role="alert">{t('leads.convert_blocked')}</p> : null}
              </section>
            </>
          ) : null}
          <div className={ui.actions}>
            <Button className={ui.button} onPress={step === 1 ? onClose : () => setStep(step - 1)}>
              {step === 1 ? t('common.cancel') : t('common.back')}
            </Button>
            {step < 3 ? (
              <Button className={`${ui.button} ${ui.primary}`} isDisabled={!stepValid} onPress={() => setStep(step + 1)}>
                {t('common.next')}
              </Button>
            ) : (
              <Button className={`${ui.button} ${ui.primary}`} isDisabled={!stepValid || convert.isPending} onPress={submit}>
                {t('leads.convert_submit')}
              </Button>
            )}
          </div>
            </>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
