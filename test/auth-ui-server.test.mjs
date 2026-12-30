import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { networkInterfaces } from 'node:os'
import test from 'node:test'

const start = async env => {
  const child = spawn(process.execPath, ['test/helpers/auth-ui-server.mjs'], {
    env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const [line] = await once(child.stdout, 'data')
  return { child, url: JSON.parse(line).url }
}
const stop = async child => { child.kill(); await once(child, 'exit') }
const lanAddress = Object.values(networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal)?.address

// True only when THIS fixture answers on `address`: a parallel test's server can hold the same port on the other address.
const answersOn = (child, url, address) => fetch(`http://${address}:${new URL(url).port}/test/proof`)
  .then(response => response.json()).then(proof => proof.instance === child.pid, () => false)

for (const [name, value] of [['未指定', undefined], ['空文字', '']]) {
  test(`${name}はローカルだけで待ち受ける`, async () => {
    const { child, url } = await start({ AUTH_UI_FIXTURE_HOST: value })
    try {
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/u)
      assert.equal((await fetch(`${url}/test/reset`)).status, 200)
      assert.equal(await answersOn(child, url, lanAddress ?? '127.0.0.1'), !lanAddress)
    } finally { await stop(child) }
  })
}

test('指定したLANアドレスで待ち受け、同じ値をURLに返す', { skip: lanAddress ? false : 'LANアドレスが無い' }, async () => {
  const { child, url } = await start({ AUTH_UI_FIXTURE_HOST: lanAddress })
  try {
    assert.equal(new URL(url).hostname, lanAddress)
    assert.equal((await fetch(`${url}/test/reset`)).status, 200)
    assert.equal(await answersOn(child, url, '127.0.0.1'), false)
  } finally { await stop(child) }
})
