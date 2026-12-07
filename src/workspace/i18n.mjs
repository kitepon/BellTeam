import { JA } from './i18n-ja.mjs'
import L_en from './i18n/en.mjs'
import L_zh_Hans from './i18n/zh-Hans.mjs'
import L_zh_Hant from './i18n/zh-Hant.mjs'
import L_ko from './i18n/ko.mjs'
import L_es from './i18n/es.mjs'
import L_es_419 from './i18n/es-419.mjs'
import L_fr from './i18n/fr.mjs'
import L_fr_CA from './i18n/fr-CA.mjs'
import L_de from './i18n/de.mjs'
import L_it from './i18n/it.mjs'
import L_pt_BR from './i18n/pt-BR.mjs'
import L_pt_PT from './i18n/pt-PT.mjs'
import L_nl from './i18n/nl.mjs'
import L_ru from './i18n/ru.mjs'
import L_uk from './i18n/uk.mjs'
import L_pl from './i18n/pl.mjs'
import L_tr from './i18n/tr.mjs'
import L_vi from './i18n/vi.mjs'
import L_th from './i18n/th.mjs'
import L_id from './i18n/id.mjs'
import L_ms from './i18n/ms.mjs'
import L_hi from './i18n/hi.mjs'
import L_bn from './i18n/bn.mjs'
import L_ta from './i18n/ta.mjs'
import L_te from './i18n/te.mjs'
import L_mr from './i18n/mr.mjs'
import L_gu from './i18n/gu.mjs'
import L_kn from './i18n/kn.mjs'
import L_ml from './i18n/ml.mjs'
import L_pa from './i18n/pa.mjs'
import L_ca from './i18n/ca.mjs'
import L_cs from './i18n/cs.mjs'
import L_da from './i18n/da.mjs'
import L_el from './i18n/el.mjs'
import L_fi from './i18n/fi.mjs'
import L_hr from './i18n/hr.mjs'
import L_hu from './i18n/hu.mjs'
import L_nb from './i18n/nb.mjs'
import L_ro from './i18n/ro.mjs'
import L_sk from './i18n/sk.mjs'
import L_sl from './i18n/sl.mjs'
import L_sv from './i18n/sv.mjs'

export const DEFAULT_LOCALE = 'ja'
// One catalog per locale id of config/i18n-locales.json ("web" field); ja is the source. A partial catalog falls back to ja per key.
export const CATALOGS = {
  ja: JA,
  en: L_en,
  'zh-Hans': L_zh_Hans,
  'zh-Hant': L_zh_Hant,
  ko: L_ko,
  es: L_es,
  'es-419': L_es_419,
  fr: L_fr,
  'fr-CA': L_fr_CA,
  de: L_de,
  it: L_it,
  'pt-BR': L_pt_BR,
  'pt-PT': L_pt_PT,
  nl: L_nl,
  ru: L_ru,
  uk: L_uk,
  pl: L_pl,
  tr: L_tr,
  vi: L_vi,
  th: L_th,
  id: L_id,
  ms: L_ms,
  hi: L_hi,
  bn: L_bn,
  ta: L_ta,
  te: L_te,
  mr: L_mr,
  gu: L_gu,
  kn: L_kn,
  ml: L_ml,
  pa: L_pa,
  ca: L_ca,
  cs: L_cs,
  da: L_da,
  el: L_el,
  fi: L_fi,
  hr: L_hr,
  hu: L_hu,
  nb: L_nb,
  ro: L_ro,
  sk: L_sk,
  sl: L_sl,
  sv: L_sv,
}

// Store/OS region tags that name one of the catalogs above (config/i18n-locales.json asc/play lists; parity is tested).
export const LOCALE_ALIASES = {
  'zh-cn': 'zh-Hans', 'zh-sg': 'zh-Hans', 'zh-tw': 'zh-Hant', 'zh-hk': 'zh-Hant', 'zh-mo': 'zh-Hant',
  'es-mx': 'es-419', 'es-us': 'es-419', 'fr-ca': 'fr-CA', 'pt': 'pt-BR', 'no': 'nb', 'nn': 'nb', 'no-no': 'nb', 'nb-no': 'nb', 'bn-bd': 'bn', 'bn-in': 'bn',
}

// Picks the best catalog for an Accept-Language header: exact tag, then primary subtag, else ja.
export function resolveLocale(acceptLanguage = '', catalogs = CATALOGS) {
  const available = new Map(Object.keys(catalogs).map(key => [key.toLowerCase(), key]))
  const wanted = String(acceptLanguage ?? '').split(',').map((part, index) => {
    const [tag, ...params] = part.trim().split(';')
    const q = params.map(p => p.trim()).find(p => p.startsWith('q='))
    return { tag: tag.trim().toLowerCase(), q: q === undefined ? 1 : Number(q.slice(2)), index }
  }).filter(item => item.tag && item.q > 0).sort((a, b) => b.q - a.q || a.index - b.index)
  for (const { tag } of wanted) {
    const hit = available.get(tag) ?? available.get(LOCALE_ALIASES[tag]?.toLowerCase()) ?? available.get(chineseScript(tag)) ?? available.get(tag.split('-')[0])
    if (hit) return hit
  }
  return DEFAULT_LOCALE
}

// zh-Hant-* / zh-Hans-* and any other zh region: Traditional only for the script or the TW/HK/MO regions.
function chineseScript(tag) { return tag.startsWith('zh-hant') ? 'zh-hant' : tag.startsWith('zh') ? 'zh-hans' : undefined }

export function catalogFor(locale, catalogs = CATALOGS) {
  return { ...JA, ...catalogs[locale] }
}

export function format(str, params) {
  return String(str).replace(/\{(\w+)\}/g, (match, name) => (params && name in params ? params[name] : match))
}
