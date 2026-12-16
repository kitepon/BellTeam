import { createHmac } from 'node:crypto'

// Browser login (README F27): the credential for one fixed origin, for the BellTeam built-in browser only.
// The item is "browser-login <name>" with lower-case fields username, password, allowed_origin, account_scope and an optional totp_secret (Base32).
export const BROWSER_CALLER = 'internal:bellteam-browser', BROWSER_SCOPE = 'internal-browser-autologin-only'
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

// RFC 6238: HMAC-SHA1, 30 s step, 6 digits. The secret stays inside this function; only the code leaves.
export function totpCode(secret, atMs) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / 30000)))
  const mac = createHmac('sha1', base32(secret)).update(counter).digest()
  const offset = mac[19] & 15
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0')
}
