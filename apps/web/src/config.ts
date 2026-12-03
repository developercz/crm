// Konfigurace prostředí se načítá za běhu z /config.json, takže jeden build slouží všem prostředím (ADR-111).
// Neobsahuje tajemství, veřejný klient OIDC používá PKCE.
export type AppConfig = { oidc: { authority: string; clientId: string; scope?: string } }

export async function loadConfig(fetcher: typeof fetch = fetch): Promise<AppConfig> {
  const res = await fetcher('/config.json', { cache: 'no-store' })
  if (!res.ok) throw new Error(`Konfigurace /config.json není dostupná (${res.status})`)
  return (await res.json()) as AppConfig
}
