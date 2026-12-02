import { UserManager, WebStorageStateStore } from 'oidc-client-ts'
import type { AppConfig } from '../config'

// Přihlášení přes Keycloak, authorization code s PKCE (ADR-23, ADR-111). Token se obnovuje tiše,
// při selhání se přihlášení zopakuje s návratem na stejnou stránku (UX 9).
export type Auth = {
  token(): Promise<string | null>
  login(returnTo: string): Promise<void>
  logout(): Promise<void>
  completeLogin(): Promise<string>
}

export function createAuth(config: AppConfig): Auth {
  const manager = new UserManager({
    authority: config.oidc.authority,
    client_id: config.oidc.clientId,
    redirect_uri: `${window.location.origin}/auth/callback`,
    post_logout_redirect_uri: window.location.origin,
    response_type: 'code',
    scope: config.oidc.scope ?? 'openid profile email',
    automaticSilentRenew: true,
    // Token jen v paměti relace prohlížeče, ne v localStorage.
    userStore: new WebStorageStateStore({ store: window.sessionStorage }),
  })
  return {
    async token() {
      const user = await manager.getUser()
      if (user && !user.expired) return user.access_token
      if (user?.refresh_token) {
        try {
          return (await manager.signinSilent())?.access_token ?? null
        } catch {
          return null
        }
      }
      return null
    },
    async login(returnTo) {
      await manager.signinRedirect({ state: { returnTo } })
    },
    async logout() {
      await manager.signoutRedirect()
    },
    async completeLogin() {
      const user = await manager.signinRedirectCallback()
      return (user.state as { returnTo?: string } | undefined)?.returnTo ?? '/'
    },
  }
}
