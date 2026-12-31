import { json, readJson } from '../http-response.mjs'
import { listAvatar, sendAvatar } from '../http-assets.mjs'
import { jobTitleOwnerMethod } from './job-titles-port.mjs'
import { shownTitle, shownTitleName } from './job-title-presets.mjs'
import { DEFAULT_OWNER_NAME } from '../owner-profile.mjs'
import { resolveLocale } from '../usage/messages.mjs'

const jst = at => `${new Date(at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })} JST`
const STATE_TEXT = { approved: '承認されました', rejected: '却下されました', stale: '役職の一覧が申請後に変わったため適用されませんでした。list_job_titlesで読み直して申請し直してください' }

// How the untouched default name is shown; the stored value stays DEFAULT_OWNER_NAME.
export const OWNER_DEFAULT_NAMES = Object.freeze({
  ja: 'オーナー', en: 'Owner', 'zh-Hans': '所有者', 'zh-Hant': '擁有者', ko: '소유자', es: 'Propietario',
  'es-419': 'Propietario', fr: 'Propriétaire', 'fr-CA': 'Propriétaire', de: 'Eigentümer', it: 'Proprietario', 'pt-BR': 'Proprietário',
  'pt-PT': 'Proprietário', nl: 'Eigenaar', ru: 'Владелец', uk: 'Власник', pl: 'Właściciel', tr: 'Sahip',
  vi: 'Chủ sở hữu', th: 'เจ้าของ', id: 'Pemilik', ms: 'Pemilik', hi: 'ओनर', bn: 'ওনার',
  ta: 'உரிமையாளர்', te: 'ఓనర్', mr: 'ओनर', gu: 'ઓનર', kn: 'ಓನರ್', ml: 'ഓണർ',
  pa: 'ਓਨਰ', ca: 'Propietari', cs: 'Vlastník', da: 'Ejer', el: 'Ιδιοκτήτης', fi: 'Omistaja',
  hr: 'Vlasnik', hu: 'Tulajdonos', nb: 'Eier', ro: 'Proprietar', sk: 'Vlastník', sl: 'Lastnik',
  sv: 'Ägare',
})
const shownDefault = request => OWNER_DEFAULT_NAMES[resolveLocale(request.headers?.['accept-language'])]
const shownOwner = (owner, request) => owner.name === DEFAULT_OWNER_NAME ? { ...owner, name: shownDefault(request) } : owner
// Untouched preset titles follow the request language; diff lines and changes stay as stored (job-titles.md, "Shown preset names").
const shownTitles = (result, locale) => result?.titles ? { ...result, titles: result.titles.map(title => shownTitle(title, locale)) } : result
const shownRequest = (item, locale) => ({
  ...item,
  ...(item.diff ? { diff: item.diff.map(entry => ({ ...entry, name: shownTitleName(entry, locale) })) } : {}),
  ...(item.affectedBots ? { affectedBots: item.affectedBots.map(bot => ({ ...bot, from: shownTitle(bot.from, locale), to: shownTitle(bot.to, locale) })) } : {}),
})

// members re-renders the CLI homes' instructions itself after owner/rules saves (bd14 E4).
// jobTitles: the members job-title port (job-titles-port.mjs); deliverMessage: the conversation.messages port for the one result message.
export function createOwnerApi({ ownerProfile, userRules, jobTitles = userRules?.jobTitles, deliverMessage = null }) {
  // One result message per decided request; it never undoes the decision.
  const tell = async result => {
    // Only a decision made now is told: an already-decided request had its message when it was decided.
    if (!result.requester || !STATE_TEXT[result.state] || result.error && result.error.code !== 'JOB_TITLES_STALE') return null
    if (!deliverMessage) return { delivered: false, error: 'MESSAGES_UNAVAILABLE' }
    try {
      await deliverMessage({ from: 'user', target: result.requester, message: `【自動記録】役職の変更申請 ${result.id} は${STATE_TEXT[result.state]}（${jst(Date.now())}）。` })
      return { delivered: true }
    } catch (error) { return { delivered: false, error: error?.code ?? 'UNKNOWN' } }
  }
  const decide = async (ids, decision, context) => {
    const results = await jobTitles.decide(ids, decision, context)
    for (const result of results) { const notice = await tell(result); if (notice) result.requesterNotice = notice }
    return results
  }
  const baseVersion = value => {
    if (!Number.isSafeInteger(value) || value < 0) throw Object.assign(new Error('JOB_TITLE_BASE_VERSION_INVALID'), { code: 'JOB_TITLE_BASE_VERSION_INVALID', status: 400 })
    return value
  }
  return async (request, response, url, context) => {
    if (request.method === 'GET' && url.pathname === '/api/owner') {
      const owner = await ownerProfile.get()
      return json(response, 200, { owner: { ...shownOwner(owner, request), ...listAvatar(owner.avatar, url) } })
    }
    if (request.method === 'GET' && url.pathname === '/api/owner/avatar') return sendAvatar(request, response, (await ownerProfile.get()).avatar, url)
    if (request.method === 'PATCH' && url.pathname === '/api/owner') {
      let changes = await readJson(request)
      // An editor that sends the shown default back has not chosen a name: drop it (not rewrite it), so a concurrent rename survives.
      const shown = shownDefault(request)
      if (shown !== DEFAULT_OWNER_NAME && typeof changes?.name === 'string' && changes.name.trim() === shown && (await ownerProfile.get()).name === DEFAULT_OWNER_NAME) {
        const { name, ...rest } = changes
        changes = rest
      }
      const owner = await ownerProfile.update(changes, context)
      return json(response, 200, { owner: shownOwner(owner, request) })
    }
    if (request.method === 'GET' && url.pathname === '/api/user-rules') return json(response, 200, { text: await userRules.get() })
    if (request.method === 'GET' && url.pathname === '/api/user-rules/history') return json(response, 200, { changes: await userRules.history() })
    if (request.method === 'PUT' && url.pathname === '/api/user-rules') {
      const text = await userRules.update((await readJson(request)).text, context)
      return json(response, 200, { text })
    }
    // Job titles: only the authenticated Owner listener captures an authorization for these routes (never the internal port).
    if (!jobTitleOwnerMethod(request.method, url.pathname)) return false
    if (!context?.capturedAuthorization) return json(response, 403, { error: 'JOB_TITLES_OWNER_REQUIRED' })
    if (!jobTitles) return json(response, 503, { error: 'MEMBERS_UNAVAILABLE' })
    const locale = resolveLocale(request.headers?.['accept-language'])
    const edited = async (changes, version) => shownTitles(await jobTitles.edit(changes, version, context), locale)
    if (url.pathname === '/api/job-titles' && request.method === 'GET') {
      const { version, titles } = await jobTitles.read(context)
      return json(response, 200, shownTitles({ version, titles }, locale))
    }
    if (url.pathname === '/api/job-title-requests') return json(response, 200, { requests: (await jobTitles.requests(url.searchParams.get('state') || undefined, context)).map(item => shownRequest(item, locale)) })
    if (url.pathname === '/api/job-title-requests/decision') {
      const { ids, decision } = await readJson(request)
      return json(response, 200, { results: await decide(ids, decision, context) })
    }
    const single = url.pathname.match(/^\/api\/job-title-requests\/([^/]+)\/(approve|reject)$/u)
    if (single) {
      const [result] = await decide([single[1]], single[2], context)
      if (result.error) return json(response, result.error.status, { error: result.error.code, state: result.state, ...(result.requesterNotice ? { requesterNotice: result.requesterNotice } : {}) })
      return json(response, 200, { result })
    }
    const bot = url.pathname.match(/^\/api\/bots\/([a-z0-9-]+)\/job-title$/u)
    if (bot) {
      const { jobTitleId } = await readJson(request)
      if (typeof jobTitleId !== 'string') return json(response, 400, { error: 'JOB_TITLE_CHANGES_INVALID' })
      return json(response, 200, await edited([{ op: 'assign', botIds: [bot[1]], jobTitleId: jobTitleId || null }]))
    }
    if (request.method === 'POST') {
      const input = await readJson(request)
      return json(response, 201, await edited([{ op: 'create', name: input.name, rules: input.rules }], baseVersion(input.baseVersion)))
    }
    const id = url.pathname.slice('/api/job-titles/'.length)
    if (request.method === 'DELETE') return json(response, 200, await edited([{ op: 'delete', id }], baseVersion(Number(url.searchParams.get('baseVersion') ?? NaN))))
    const input = await readJson(request)
    // An editor that sends the shown preset name back has not renamed it; baseVersion refuses a concurrent change.
    if (typeof input.name === 'string') {
      const stored = (await jobTitles.read(context)).titles.find(title => title.id === id)
      if (stored && input.name.trim() === shownTitleName(stored, locale)) input.name = stored.name
    }
    const change = { op: 'update', id, ...(input.name === undefined ? {} : { name: input.name }), ...(input.rules === undefined ? {} : { rules: input.rules }) }
    return json(response, 200, await edited([change], baseVersion(input.baseVersion)))
  }
}
