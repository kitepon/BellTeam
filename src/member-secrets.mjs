// The one secret rule for work/, docs/evidence/ and shared tools (docs/architecture/modules/members/work-reader.md, "Secret rule"; SEC-278).
// Refused whatever the extension, at any depth.
const ALWAYS = /^(\.git-credentials|\.netrc|\.npmrc|\.pypirc|cookies.*|storagestate.*|\.env.*|id_rsa.*|id_ed25519.*)$|\.(pem|key|p12|pfx|p8|kdbx|keystore|jks)$/iu
const KEYWORD = /(^|[._-])(env|secrets?|credentials?|tokens?|passw(or)?d|api[._-]?keys?|private[._-]?keys?|service[._-]?account|id_rsa|id_ed25519|kdbx)([._-]|$)/iu
// shortcut: a literal secret inside a source, prose, or diagram file is caught only by the private-key check.
const SOURCE = /\.(mjs|cjs|js|jsx|ts|tsx|py|rs|go|java|kt|swift|c|h|cpp|cs|rb|php|md)$/iu
const DIAGRAM = /^(?!\.).+\.(?:c4|machine\.json)$/iu

// file: this segment is a regular file (only then may a source/prose/diagram extension outweigh a keyword).
export const isSecretName = (name, { file = false } = {}) => ALWAYS.test(name) || (KEYWORD.test(name) && !(file && (SOURCE.test(name) || DIAGRAM.test(name))))
export const isSecretPath = (segments, { file = false } = {}) => segments.some((part, at) => isSecretName(part, { file: file && at === segments.length - 1 }))

// A key block, not a mention of its header: the BEGIN line followed by a Base64 line (real or JSON-escaped breaks, diff prefix or indent allowed).
// The END line is not required, so a truncated file or a diff hunk with the head of a key is refused too.
const BREAK = String.raw`(?:\r?\n|(?:\\+r)?\\+n)[+\- ]?[ \t]*`
const PRIVATE_KEY = new RegExp(String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[ \t]*(?:${BREAK}(?:[A-Za-z][A-Za-z0-9-]*: [^\r\n]*)?)*${BREAK}[A-Za-z0-9+/]{16,}`, 'u')
export const hasPrivateKey = text => PRIVATE_KEY.test(text)
