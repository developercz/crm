import { Fragment } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { MarketingConsentStatus } from '../../api/types'
import { localized, useI18n } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import ui from '../../components/ui.module.css'
import record from '../../components/record.module.css'

// Stav souhlasů z Marketingu jen pro čtení na detailu kontaktu a leadu (ADR-237). Vlastníkem souhlasů je Marketing, CRM
// stav neukládá a čte ho při zobrazení. Nedostupný Marketing nebo vypnutý konektor je klidné sdělení, ne chyba stránky.
export function ConsentPanel({ type, id }: { type: 'contact' | 'lead'; id: string }) {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const consents = useQuery({
    queryKey: ['marketing-consents', type, id],
    queryFn: () => api.get<MarketingConsentStatus>(`/v1/${type === 'contact' ? 'contacts' : 'leads'}/${id}/marketing-consents`),
    retry: false,
    staleTime: 60_000,
  })
  const unavailable = consents.error instanceof ApiError && consents.error.status === 503
  return (
    <section aria-labelledby={`consents-${type}`}>
      <h2 id={`consents-${type}`}>{t('marketing.consents_title')}</h2>
      {consents.isPending ? (
        <Skeleton lines={2} label={t('common.loading')} />
      ) : unavailable ? (
        <p className={ui.hint} role="status">
          {t('marketing.consents_unavailable')}
        </p>
      ) : consents.error ? (
        <ProblemAlert error={consents.error} />
      ) : !consents.data.found ? (
        <p className={ui.hint}>{t('marketing.consents_not_found')}</p>
      ) : (
        <>
          {consents.data.suppressed ? <p className={ui.hint}>{t('marketing.consents_suppressed')}</p> : null}
          {consents.data.consents.length ? (
            <dl className={record.fields}>
              {consents.data.consents.map((c) => (
                <Fragment key={c.purpose}>
                  <dt>{localized(c.label, c.label_translations, i18n.locale)}</dt>
                  <dd>
                    {t('marketing.consent_status', { status: c.status })}
                    {c.changed_at ? ` · ${i18n.dateTime(c.changed_at)}` : ''}
                  </dd>
                </Fragment>
              ))}
            </dl>
          ) : (
            <p className={ui.hint}>{t('marketing.consents_none')}</p>
          )}
          <p className={ui.hint}>{t('marketing.consents_owner_hint')}</p>
        </>
      )}
    </section>
  )
}
