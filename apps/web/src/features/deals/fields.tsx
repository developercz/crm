import { Button, FieldError, Input, Label, ListBox, ListBoxItem, Popover, Select, SelectValue, TextField } from 'react-aria-components'
import { useI18n } from '../../i18n/I18n'
import { CURRENCIES } from './money'
import ui from '../../components/ui.module.css'
import styles from './Deal.module.css'

// Částka s měnou. Hodnota se posílá jako řetězec s dvěma desetinnými místy (Money).
export function AmountField({ defaultAmount, defaultCurrency, isDisabled, description }: { defaultAmount?: string; defaultCurrency: string; isDisabled?: boolean; description?: string }) {
  const i18n = useI18n()
  const { t } = i18n
  return (
    <div className={styles.amount}>
      <TextField name="amount" defaultValue={defaultAmount} isRequired isDisabled={isDisabled} className={ui.field} validate={(v) => (v && i18n.parseAmount(v) === null ? t('deals.amount_invalid') : null)}>
        <Label>{t('deals.field_amount')}</Label>
        <Input inputMode="decimal" />
        {description ? <span className={ui.hint}>{description}</span> : null}
        <FieldError className={ui.fieldError} />
      </TextField>
      <Select name="currency" defaultSelectedKey={defaultCurrency} isRequired isDisabled={isDisabled} className={ui.field}>
        <Label>{t('deals.field_currency')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox}>
            {CURRENCIES.map((c) => (
              <ListBoxItem key={c} id={c} className={ui.option}>
                {c}
              </ListBoxItem>
            ))}
          </ListBox>
        </Popover>
      </Select>
    </div>
  )
}
