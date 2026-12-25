import { Button, FieldError, Input, Label, ListBox, ListBoxItem, Popover, Select, SelectValue, Text, TextField } from 'react-aria-components'
import { useI18n } from '../../i18n/I18n'
import { currencyOptions, useDealCurrencies } from './currencies'
import ui from '../../components/ui.module.css'
import styles from './Deal.module.css'

// Částka s měnou. Hodnota se posílá jako řetězec s dvěma desetinnými místy (Money). Měny nabízí politika allowed_currencies,
// bez defaultCurrency se předvybere výchozí měna nového obchodu (ADR-181). Uložená měna mimo politiku zůstává v nabídce
// s upozorněním, protože změna politiky nepůsobí zpětně a novou částku v ní API nepřijme.
export function AmountField({ defaultAmount, defaultCurrency, isDisabled, description }: { defaultAmount?: string; defaultCurrency?: string; isDisabled?: boolean; description?: string }) {
  const i18n = useI18n()
  const { t } = i18n
  const currencies = useDealCurrencies()
  const options = currencyOptions(currencies.allowed, defaultCurrency)
  const removed = options.find((o) => !o.allowed)
  return (
    <div className={styles.amount}>
      <TextField name="amount" defaultValue={defaultAmount} isRequired isDisabled={isDisabled} className={ui.field} validate={(v) => (v && i18n.parseAmount(v) === null ? t('deals.amount_invalid') : null)}>
        <Label>{t('deals.field_amount')}</Label>
        <Input inputMode="decimal" />
        {description ? <span className={ui.hint}>{description}</span> : null}
        <FieldError className={ui.fieldError} />
      </TextField>
      <Select name="currency" defaultSelectedKey={defaultCurrency ?? currencies.defaultCurrency} isRequired isDisabled={isDisabled} className={ui.field}>
        <Label>{t('deals.field_currency')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox}>
            {options.map((c) => (
              <ListBoxItem key={c.id} id={c.id} textValue={`${c.id} ${i18n.currencyName(c.id)}`} className={ui.option}>
                {c.allowed ? c.id : t('deals.currency_not_allowed_option', { code: c.id })}
              </ListBoxItem>
            ))}
          </ListBox>
        </Popover>
        {removed && !isDisabled ? <Text slot="description" className={ui.hint}>{t('deals.currency_not_allowed_hint', { code: removed.id })}</Text> : null}
      </Select>
    </div>
  )
}
