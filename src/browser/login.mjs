// Sign-in pages in the sidecar Chromium: passkeys cannot work there (no authenticator, and the native dialog freezes the page),
// and the DOM mirror must never carry a password form. Contract: docs/architecture/modules/browser/README.md ("ログインページ").

// Pre-load shim: WebAuthn reports "unavailable" at once, so Google/Apple/Microsoft skip passkey and go on to password / phone prompt.
function passkeyShim() {
  try {
    const PKC = window.PublicKeyCredential
    if (PKC) {
      PKC.isUserVerifyingPlatformAuthenticatorAvailable = () => Promise.resolve(false)
      PKC.isConditionalMediationAvailable = () => Promise.resolve(false)
    }
    const creds = navigator.credentials
    if (!creds) return
    for (const name of ['get', 'create']) {
      const original = creds[name]?.bind(creds)
      if (original) creds[name] = (options, ...rest) => options?.publicKey
        ? Promise.reject(new DOMException('Platform authenticator unavailable in headless browser', 'NotAllowedError'))
        : original(options, ...rest)
    }
  } catch {}
}
export const PASSKEY_SHIM_SOURCE = `(${passkeyShim.toString()})()`

const AUTH_HOSTS = new Set(['accounts.google.com', 'appleid.apple.com', 'idmsa.apple.com', 'login.microsoftonline.com'])

// Server-only reason (not in the client's DOM_FALLBACK_REASONS, like dom_unsupported): the panel shows plain "映像" for it.
export const LOGIN_PAGE_REASON = 'login_page'

export function isAuthUrl(url) {
  try {
    const u = new URL(url)
    return AUTH_HOSTS.has(u.hostname) || (u.hostname === 'github.com' && /^\/login(\/|$)/u.test(u.pathname))
      // appstoreconnect.apple.com/login embeds idmsa.apple.com in a cross-origin iframe, so DOM would start blank.
      || (u.hostname === 'appstoreconnect.apple.com' && /^\/login(\/|$)/u.test(u.pathname))
  } catch { return false }
}
