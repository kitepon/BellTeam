import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { OwnerProfile, USER_LANGUAGES, ownerInstructions } from '../src/owner-profile.mjs'

test('オーナープロフィールを既定値で初期化しJSON正本へ保存する', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-owner-default-'))
  const service = new OwnerProfile({ root })

  assert.deepEqual(await service.initialize(), {
    schema: 'bellteam.owner-profile.v1',
    name: 'オーナー',
    profile: '',
    avatar: '',
    xUrl: '',
    githubUrl: '',
    links: [],
    language: '',
  })
  assert.deepEqual(JSON.parse(await readFile(join(root, 'owner/profile.json'), 'utf8')), await service.get())
})

test('オーナープロフィールを検証して更新し、別インスタンスから再読込できる', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-owner-update-'))
  const service = new OwnerProfile({ root })
  await service.initialize()

  const saved = await service.update({
    name: ' 利用者 ',
    profile: 'BellTeamを作っている。',
    avatar: 'data:image/png;base64,iVBORw0KGgo=',
    xUrl: 'https://x.com/example-user',
    githubUrl: 'https://github.com/example-user',
    links: [{ label: 'ブログ', url: 'https://example.com/example-user' }],
  })

  assert.equal(saved.name, '利用者')
  assert.deepEqual(await new OwnerProfile({ root }).get(), saved)
})

test('SNS URLとその他URLは公開Webプロフィールだけを受け付ける', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-owner-url-'))
  const service = new OwnerProfile({ root })
  await service.initialize()

  await assert.rejects(service.update({ xUrl: 'https://example.com/example-user' }), /OWNER_X_URL_INVALID/u)
  await assert.rejects(service.update({ githubUrl: 'https://gitlab.com/example-user' }), /OWNER_GITHUB_URL_INVALID/u)
  await assert.rejects(service.update({ links: [{ label: 'ローカル', url: 'file:///tmp/profile' }] }), /OWNER_LINK_URL_INVALID/u)
})

test('共通起動指示へ生成するオーナー情報は情報源を含み、アバター本体を含めない', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-owner-context-'))
  const service = new OwnerProfile({ root })
  await service.initialize()
  await service.update({
    name: '利用者', profile: 'プロダクトオーナー', avatar: 'data:image/png;base64,iVBORw0KGgo=',
    xUrl: 'https://x.com/example-user', githubUrl: 'https://github.com/example-user',
    links: [{ label: '仕様書', url: 'https://example.com/spec' }],
  })

  const context = ownerInstructions(await service.get())
  assert.match(context, /^# オーナー情報/u)
  assert.match(context, /名前: 「利用者」/u)
  assert.match(context, /GitHub: https:\/\/github\.com\/example-user/u)
  assert.match(context, /「仕様書」: https:\/\/example\.com\/spec/u)
  assert.doesNotMatch(context, /iVBORw0KGgo/u)
})

test('ユーザーの言語の保存・解除・拒否と起動指示の1行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-owner-language-'))
  const service = new OwnerProfile({ root })
  await service.initialize()
  const line = async () => ownerInstructions(await service.get()).match(/^ユーザーの言語: .*$/mu)[0]
  assert.equal(await line(), 'ユーザーの言語: 未設定（ユーザーが書いた言語を使う）')

  await service.update({ language: 'ja' })
  await service.update({ name: '利用者' })
  assert.equal((await service.get()).language, 'ja')
  assert.equal(await line(), 'ユーザーの言語: Japanese (ja)')
  for (const language of ['xx', 'JA', null, 1]) await assert.rejects(service.update({ language }), /OWNER_LANGUAGE_INVALID/u)
  assert.equal((await service.get()).language, 'ja')
  await service.update({ language: '' })
  assert.equal((await service.get()).language, '')

  // A file without the field, or with an id this version does not know, reads as not set.
  for (const language of [undefined, 'xx']) {
    await writeFile(service.path, JSON.stringify({ schema: 'bellteam.owner-profile.v1', name: '利用者', links: [], language }))
    assert.equal((await service.get()).language, '')
  }
})

test('言語の一覧はconfig/i18n-locales.jsonと一致する', async () => {
  const { locales } = JSON.parse(await readFile(new URL('../config/i18n-locales.json', import.meta.url), 'utf8'))
  assert.deepEqual(USER_LANGUAGES, locales.map(locale => locale.id))
})

test('言語の保存はsrcだけの配布物で動く（configを持たない）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-owner-package-'))
  await cp(new URL('../src', import.meta.url), join(root, 'src'), { recursive: true })
  const packaged = await import(pathToFileURL(join(root, 'src/owner-profile.mjs')))
  assert.equal((await new packaged.OwnerProfile({ root }).update({ language: 'zh-Hans' })).language, 'zh-Hans')
})
