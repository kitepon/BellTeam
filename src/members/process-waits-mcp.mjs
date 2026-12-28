import { objectSchema } from '../mcp-schema.mjs'

// No botId on any tool: the caller always acts on its own waits (R3, R5).
export const processWaitTools = [
  {
    name: 'start_process_wait',
    description: 'main-serverのBellTeam本体コンテナで、自分のプロジェクトフォルダでsh -cのコマンドを一回だけ実行し、終わったら自分へ知らせる。checkAfterMinutesを過ぎてもまだ動いていれば、止めずに自分へ判断（extend_process_wait か cancel_process_wait）を求める。本体の再起動・AI全体停止・Bot削除では中断し、再実行はしない。connect（工程表のproject/plan/task）は必須で、その工程の「他条件に接続」になる。接続した工程がin-progressなら先にtodo retractしてpendingへ戻す（in-progressはlatticeが毎分起こすため）。分〜数十分の外部待ち（`gh run watch --exit-status`のCI、auto-merge PR、公開直後のnpm/URL確認）にも使い、set_scheduleは数時間〜数日の待ちと決まった時刻だけにする。リモート席の手元のビルド待ちには使えず、席のCLIの背景待ちを使う。',
    inputSchema: objectSchema({
      name: { type: 'string', minLength: 1, maxLength: 100 },
      command: { type: 'string', minLength: 1, maxLength: 8000 },
      checkAfterMinutes: { type: 'integer', minimum: 1, description: '最初の確認までの分数。1440（24時間）を超える値は1440に丸める。' },
      connect: { type: 'object', properties: { project: { type: 'string' }, plan: { type: 'string' }, task: { type: 'string' } }, required: ['project', 'plan', 'task'], additionalProperties: false },
    }, ['name', 'command', 'checkAfterMinutes', 'connect']),
  },
  {
    name: 'list_process_waits',
    description: '自分のprocess waitを一覧する（状態・経過・延長回数・出力の末尾）。既定は終了済みを含まない。',
    inputSchema: objectSchema({ includeClosed: { type: 'boolean' } }),
  },
  {
    name: 'extend_process_wait',
    description: 'まだ動いているprocess waitの確認期限を延ばす。プロセスは止めない。checkAfterMinutesは1440に丸める。',
    inputSchema: objectSchema({ id: { type: 'string', minLength: 1 }, checkAfterMinutes: { type: 'integer', minimum: 1 } }, ['id', 'checkAfterMinutes']),
  },
  {
    name: 'cancel_process_wait',
    description: 'process waitを止める（プロセスグループへSIGTERM、250ms後にSIGKILL）。接続は外れる。',
    inputSchema: objectSchema({ id: { type: 'string', minLength: 1 }, reason: { type: 'string', maxLength: 500 } }, ['id']),
  },
]

const call = (method, extra = {}) => ({ processWaits, from, args, fork, clone }) => {
  const host = typeof processWaits === 'function' ? processWaits() : processWaits
  // The host is parent-resident; before it exists nothing is saved.
  if (!host) throw Object.assign(new Error('PROCESS_WAIT_UNAVAILABLE'), { code: 'PROCESS_WAIT_UNAVAILABLE', status: 503 })
  return host[method]({ ...args, ownerId: from, fork, ...(clone && { clone }), ...extra })
}

export const processWaitToolHandlers = {
  start_process_wait: call('startWait'),
  list_process_waits: call('list'),
  extend_process_wait: call('extend'),
  cancel_process_wait: call('cancel'),
}
