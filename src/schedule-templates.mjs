// A template expands ONCE at save into the stored command (exit 0 done, 75 not yet, other = failed); `until` is a hard deadline.
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/u
const NUMBER = /^[1-9]\d{0,17}$/u
const PACKAGE = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/u
const VERSION = /^[\w.+-]{1,100}$/u
const quote = value => `'${String(value).replaceAll("'", `'\\''`)}'`
const url = value => {
  if (typeof value !== 'string' || value.length > 2000 || /\s/u.test(value)) return false
  try { return ['http:', 'https:'].includes(new URL(value).protocol) } catch { return false }
}

// shortcut: no jq filter for `url`, 2xx = done and 404 = not yet; add one when a caller needs a body check.
const kinds = {
  ci: {
    fields: { repo: value => REPO.test(value), run: value => NUMBER.test(value) },
    check: ({ repo, run }) => `out=$(gh run view ${run} -R ${quote(repo)} --json status,conclusion --jq '.status + " " + (.conclusion // "")') || exit 1
case "$out" in "completed success") echo "CI run ${run}: success"; exit 0;; completed*) echo "CI run ${run}: $out" >&2; exit 1;; esac
exit 75`,
  },
  'pr-merged': {
    fields: { repo: value => REPO.test(value), number: value => NUMBER.test(value) },
    check: ({ repo, number }) => `out=$(gh pr view ${number} -R ${quote(repo)} --json state,autoMergeRequest --jq '.state + " " + (.autoMergeRequest == null | tostring)') || exit 1
case "$out" in
  "MERGED "*) echo "PR ${number}: merged"; exit 0;;
  "OPEN false") exit 75;;
  "OPEN true") push=$(gh api repos/${quote(repo)} --jq .permissions.push) || exit 1
    [ "$push" = true ] || exit 75
    echo 'PR #${number} (${repo}) is on a writable repository without GitHub auto-merge enabled; it will not merge unattended. Add a Lattice predecessor/task connection in the merging Bot lane, use template.kind="ci" to wait on CI before merging yourself, or enable GitHub auto-merge.' >&2; exit 1;;
esac
echo "PR ${number}: $out" >&2; exit 1`,
  },
  npm: {
    fields: { package: value => PACKAGE.test(value), version: value => VERSION.test(value) },
    check: ({ package: name, version }) => {
      const latest = version.includes('-') ? '' : `
latest=$(npm view ${quote(name)} dist-tags.latest 2>&1) || { case "$latest" in *E404*) exit 75;; esac; echo "$latest" >&2; exit 1; }
[ "$latest" = ${quote(version)} ] || exit 75`
      return `tarball=$(npm view ${quote(`${name}@${version}`)} dist.tarball 2>&1) || { case "$tarball" in *E404*) exit 75;; esac; echo "$tarball" >&2; exit 1; }
[ -n "$tarball" ] || exit 75
code=$(curl -sIL -o /dev/null -w '%{http_code}' "$tarball") || exit 1
case "$code" in 2??) ;; 404) exit 75;; *) echo "tarball HTTP $code" >&2; exit 1;; esac${latest}
echo ${quote(version)}; exit 0`
    },
  },
  url: {
    fields: { url },
    check: ({ url: target }) => `code=$(curl -s -o /dev/null -w '%{http_code}' ${quote(target)}) || exit 1
case "$code" in 2??) echo "HTTP $code"; exit 0;; 404) exit 75;; esac
echo "HTTP $code" >&2; exit 1`,
  },
}

const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/u
export function parseIsoTimestamp(value) {
  if (typeof value !== 'string') return Number.NaN
  const match = ISO_TIMESTAMP.exec(value)
  if (!match) return Number.NaN
  const [, y, mo, d, h, mi, s, , tz, , oh, om] = match
  const [year, month, day, hour, minute, second] = [y, mo, d, h, mi, s].map(Number)
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return Number.NaN
  if (tz !== 'Z' && (Number(oh) > 23 || Number(om) > 59)) return Number.NaN
  const probe = new Date(Date.UTC(year, month - 1, day))
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return Number.NaN
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : Number.NaN
}

export const TEMPLATE_KINDS = Object.freeze(Object.keys(kinds))
const invalid = () => { throw new Error('SCHEDULE_TEMPLATE_INVALID') }

export function validateTemplate(template, { strictUntil = true } = {}) {
  const kind = kinds[template?.kind]
  if (!kind || !Object.hasOwn(kinds, template.kind) || Object.keys(template).some(key => !['kind', 'params', 'until'].includes(key))) invalid()
  const { params, until } = template
  if (!params || typeof params !== 'object' || Array.isArray(params)
    || Object.keys(params).sort().join() !== Object.keys(kind.fields).sort().join()
    || Object.entries(kind.fields).some(([key, check]) => typeof params[key] !== 'string' || !check(params[key]))) invalid()
  const untilMs = strictUntil ? parseIsoTimestamp(until) : (typeof until === 'string' ? Date.parse(until) : Number.NaN)
  if (!Number.isFinite(untilMs)) invalid()
  return kind
}

export function expandTemplate(template, options) {
  const kind = validateTemplate(template, options)
  const deadline = Math.floor(Date.parse(template.until) / 1000)
  const command = `[ "$(date +%s)" -ge ${deadline} ] && { echo "deadline passed: ${new Date(deadline * 1000).toISOString()}" >&2; exit 1; }\n${kind.check(template.params)}`
  if (command.length > 8000) throw new Error('SCHEDULE_COMMAND_INVALID')
  return command
}
