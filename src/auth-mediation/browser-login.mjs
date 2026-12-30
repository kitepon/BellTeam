import { createHmac } from 'node:crypto'

// Browser login (README F27, F29): the credential for one fixed origin, for the BellTeam built-in browser only.
// The item is "browser-login <name>" with lower-case fields username, password, allowed_origin, account_scope and an optional totp_secret (raw Base32, or an otpauth://totp/... URI; a native 1Password One-Time Password field of any label counts as totp_secret).
export const BROWSER_CALLER = 'internal:bellteam-browser', BROWSER_SCOPE = 'internal-browser-autologin-only'
export const SEAT_LOGIN_SCOPE = 'seat-browser-login' // F29: a login a Bot's own grant may use; the Google auto-login items never carry it
export const BROWSER_ITEM = /^browser-login [a-z0-9][a-z0-9._-]{0,63}$/u
export const BROWSER_ORIGIN = /^https:\/\/[a-z0-9.-]{1,253}(?::\d{1,5})?$/u

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
function base32(text) {
  const clean = text.replace(/[\s-]/gu, '').replace(/=+$/u, '').toUpperCase()
  if (!clean || [...clean].some(c => !B32.includes(c))) throw new Error('BROWSER_TOTP_INVALID')
  let bits = 0, value = 0
  const out = []
  for (const c of clean) { value = (value << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8 } }
  return Buffer.from(out)
}

// RFC 6238 (default HMAC-SHA1, 30 s, 6 digits). The secret stays inside this function; only the code leaves.
// An otpauth://totp/... URI supplies its secret and honours its algorithm (SHA1/SHA256/SHA512), period and digits (6-8); any other value is BROWSER_TOTP_INVALID.
export function totpCode(secret, atMs) {
  let key = secret, algorithm = 'sha1', period = 30, digits = 6
  if (/^otpauth:/iu.test(secret.trim())) {
    let u
    try { u = new URL(secret.trim()) } catch { throw new Error('BROWSER_TOTP_INVALID') }
    const p = u.searchParams, algo = (p.get('algorithm') ?? 'SHA1').toLowerCase()
    if (u.hostname !== 'totp' || !['sha1', 'sha256', 'sha512'].includes(algo)) throw new Error('BROWSER_TOTP_INVALID')
    key = p.get('secret') ?? ''; algorithm = algo; period = Number(p.get('period') ?? 30); digits = Number(p.get('digits') ?? 6)
    if (!Number.isInteger(period) || period < 1 || period > 300 || ![6, 7, 8].includes(digits)) throw new Error('BROWSER_TOTP_INVALID')
  }
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / (period * 1000))))
  const mac = createHmac(algorithm, base32(key)).update(counter).digest()
  const offset = mac[mac.length - 1] & 15
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, '0')
}
