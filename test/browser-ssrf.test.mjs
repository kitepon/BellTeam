import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { assertSafeNavigationUrl } from '../src/browser/settings.mjs'

const refused = url => { try { assertSafeNavigationUrl(url); return false } catch (e) { return e.code === 'BROWSER_SSRF_BLOCKED' } }

test('ssrf-ipv6: every literal form of loopback, link-local, unique-local, multicast and embedded private IPv4 is refused, public addresses pass', () => {
  for (const host of ['[::1]', '[::]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::ffff:a00:1]', '[::ffff:c0a8:101]', '[::127.0.0.1]', '[fe80::1]', '[febf::1]', '[fec0::1]', '[fc00::1]', '[fd12:3456::1]',
    '[ff02::1]', '[64:ff9b::7f00:1]', '[64:ff9b::a9fe:a9fe]', '[2002:7f00:1::]', '[2002:a9fe:a9fe::1]', '[2001:0:4136:e378:8000:63bf:3fff:fdd2]', '[0:0:0:0:0:0:0:1]']) {
    assert.ok(refused('http://' + host + '/'), host)
  }
  for (const host of ['[2606:4700:4700::1111]', '[2001:4860:4860::8888]', '[::ffff:808:808]', '[64:ff9b::808:808]', '[2002:808:808::]']) assert.ok(!refused('https://' + host + '/'), host)
})

test('ssrf-ipv4: private, loopback, link-local, CGNAT, multicast and reserved IPv4 (also as decimal or hex) are refused', () => {
  for (const host of ['127.0.0.1', '127.255.0.2', '0.0.0.0', '10.1.2.3', '172.17.0.1', '192.168.0.9', '169.254.169.254', '100.64.0.1', '224.0.0.1', '255.255.255.255', '2130706433', '0x7f000001', '0177.0.0.1', 'localhost', 'x.localhost', 'a.internal', 'b.local']) {
    assert.ok(refused('http://' + host + '/'), host)
  }
  assert.ok(!refused('https://93.184.216.34/'))
})

// The name -> address step cannot be seen from a URL, so the sidecar closes loopback at the packet level (entrypoint.sh): this pins the rule set.
const entry = readFileSync(new URL('../distribution/browser-sidecar/entrypoint.sh', import.meta.url), 'utf8')
const rules = entry.split('\n').filter(l => /^\s*(ip6?tables)\b/u.test(l) && !l.trim().startsWith('#'))

test('eg-rules: loopback is closed to page traffic; only root, the launcher CDP source and Docker DNS may use lo, in front of the 127/8 reject', () => {
  const at = re => rules.findIndex(l => re.test(l))
  const reject127 = at(/-d "\$net" -j REJECT/u)
  assert.ok(reject127 > 0)
  assert.ok(!rules.some(l => /^iptables -A OUTPUT -o lo -j ACCEPT$/u.test(l.trim())), 'no blanket accept on lo')
  for (const re of [/-o lo -m owner --uid-owner 0 -j ACCEPT/u, /-o lo -s 127\.0\.0\.2 -d 127\.0\.0\.1 -j ACCEPT/u, /-o lo -d 127\.0\.0\.11 -p "\$proto" -m conntrack --ctorigdstport 53 -j ACCEPT/u]) {
    const i = at(re); assert.ok(i >= 0 && i < reject127, String(re))
  }
  assert.match(entry, /for net in [^\n]*127\.0\.0\.0\/8[^\n]*; do/u)
  assert.match(entry, /\|\| echo 1\)" = 0 \]; then[\s\S]*ip6tables -A OUTPUT -d "\$net" -j REJECT/u, 'IPv6 rules when the stack is on')
  for (const net of ['::/96', '::ffff:0:0/96', '64:ff9b::/96', '2002::/16', '2001::/32', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8']) assert.ok(entry.includes(net), net)
  assert.match(entry, /^set -eu$/mu) // any failing rule exits before Chromium exists
  assert.match(entry, /iptables -C OUTPUT -o lo -s 127\.0\.0\.2 -d 127\.0\.0\.1 -j ACCEPT/u)
})
