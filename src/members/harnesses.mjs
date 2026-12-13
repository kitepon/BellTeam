// Single list of Bot harnesses; gemini-web is developer-only (gemini-web README §6), hidden wherever distribution-profile says false.
import { developerAccessAllowed } from '../distribution-profile.mjs'

export const MEMBER_HARNESSES = Object.freeze(['claude', 'codex', 'grok', 'cursor', 'antigravity', ...(developerAccessAllowed ? ['gemini-web'] : [])])
