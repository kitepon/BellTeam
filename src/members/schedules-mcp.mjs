import { objectSchema } from '../mcp-schema.mjs'
import { expandTemplate, TEMPLATE_KINDS } from '../schedule-templates.mjs'

const intervalScheduleProperties = {
  intervalDays: { type: 'integer', minimum: 1, description: 'interval_days用。開始日から何日おきに実行するか。2なら開始日・2日後・4日後。' },
  startDate: { type: 'string', description: 'interval_days用。開始日（YYYY-MM-DD、指定timezoneの暦日）。' },
  time: { type: 'string', description: 'interval_days用。実行時刻（HH:mm）。' },
  intervalHours: { type: 'integer', minimum: 1, maximum: 24, description: 'interval_hours用。毎日の開始時刻から何時間おきに実行するか。' },
  startHour: { type: 'integer', minimum: 0, maximum: 23, description: 'interval_hours用。開始時（含む）。' },
  endHour: { type: 'integer', minimum: 0, maximum: 23, description: 'interval_hours用。終了時（含む）。開始より小さければ翌日、同じなら一回。' },
  minute: { type: 'integer', minimum: 0, maximum: 59, description: 'interval_hours用。実行する分。既定は0。' },
}

export const botScheduleTools = [
  {
    name: 'set_schedule',
    description: 'Botの自動実行予定を追加または更新する。一回はkind=onceとat、cron式はkind=cronとexpression、日おきはkind=interval_daysとintervalDays・startDate・time、時間帯内の時間おきはkind=interval_hoursとintervalHours・startHour・endHourを使う。kind=after_turnは現在の対象Botのターンが通常終了・エラー終了・停止で終わった時にpromptを一度だけ実行する。対象Botの実行中ターンがなければ直ちに実行する。prompt専用で時刻フィールドは使わない。実行内容はpromptかcommandのどちらか一方。botId省略時は自分。用途は、数時間〜数日かかる再起動をまたぐ待ち（ストア審査、数日がかりの上流リリース）と、決まった時刻だけ。main-serverのコマンド・ビルド・試験や、分〜数十分のCI・auto-merge PR・公開直後のnpm/URL確認の待ちにはstart_process_waitを使う。非同期ジョブを見張る目的でkind=onceに推測したatを置いてはならない。',
    inputSchema: objectSchema({
      id: { type: 'string', description: '更新する予定ID。新規追加では省略する。' },
      name: { type: 'string', maxLength: 100 },
      kind: { type: 'string', enum: ['once', 'cron', 'interval_days', 'interval_hours', 'after_turn'] },
      ...intervalScheduleProperties,
      at: { type: 'string', description: '一回実行のISO日時' },
      expression: { type: 'string', description: '反復実行のcron式' },
      timezone: { type: 'string', description: 'IANA timezone。既定はAsia/Tokyo' },
      prompt: { type: 'string', minLength: 1, maxLength: 8000, description: 'AIへの指示。commandと同時には指定しない。' },
      command: { type: 'string', minLength: 1, maxLength: 8000, description: 'Botのプロジェクトフォルダでsh -cとして実行するコマンド。既定では正常時はAIを起こさず、失敗した時だけ予定所有Botとユーザーへ知らせる。' },
      notify: { type: 'string', enum: ['failure', 'result'], description: 'command用。resultにすると、終了コード0で終わった時に結果（末尾5行）を予定所有Botだけへ届け、ユーザーには失敗として出さない。終了コード75は「まだ終わっていない」で何も届けず、反復予定は次回また確かめる（onceでの75は失敗扱い）。反復予定でnotify=resultを使う時はuntil（またはtemplate.until）の期限が必須で、期限を過ぎると予定を止めて予定所有Botへ一度だけ知らせる。それ以外の非0は既定どおり失敗として予定所有Botとユーザーへ届く。待っている物の失敗（CIの失敗など）は0で終えて本文に書く。結果を受けた反復予定はremove_scheduleで消す。更新で省略すると今の値を保つ。既定はfailure。' },
      connect: { type: 'object', description: 'この予定を工程表の「他条件に接続」の条件にする。反復予定でconnectを使う時は期限が必須で、template（until必須）か、commandとuntilを指定する（無いとSCHEDULE_UNTIL_REQUIRED）。特定時刻まで待つ時はkind=onceとatとcommand（例: true）を使う。終了コード0で接続を完了して予定を止め、75は何もせず次回また確かめ、それ以外の非0・期限切れ・onceでの75は担当レーンのBotへ失敗を一回知らせて予定を止める（Ownerへは知らせない）。他のBotや席の作業待ちに予定は使えない（前工程かtask接続を使う）。notify=resultとは同時に使えない。接続は更新で変えられない（削除して作り直す）。', properties: { project: { type: 'string' }, plan: { type: 'string' }, task: { type: 'string' } }, required: ['project', 'plan', 'task'], additionalProperties: false },
      template: { type: 'object', description: `commandの代わりに、数時間〜数日かかる、放っておいても外部で自律進行する処理（短い・中程度の待ちはstart_process_wait）の確認コマンドを作る。保存時に一度だけcommandへ展開する。kind: ${TEMPLATE_KINDS.join(' / ')}（ci: repo,run。pr-merged: repo,number（外部リポまたは GitHub auto-merge 有効PR専用。自チームがマージするPRは担当レーンの前工程か ci を使う）。npm: package,version。url: url）。untilは期限（ISO日時）で、過ぎると予定は止まり失敗として知らせる。commandとは同時に使えない。`, properties: { kind: { type: 'string', enum: TEMPLATE_KINDS }, params: { type: 'object' }, until: { type: 'string' } }, required: ['kind', 'params', 'until'], additionalProperties: false },
      until: { type: 'string', description: 'notify=resultまたはconnectの反復予定の期限（ISO日時、必須）。期限を過ぎるとコマンドを実行せず予定を自動で止め、notify=resultは予定所有Botへ、connectは担当レーンのBotへ一度だけ知らせる。template指定時はtemplate.untilが使われる。' },
      enabled: { type: 'boolean' },
      botId: { type: 'string', minLength: 1, description: '対象Bot ID。省略時は自分。' },
    }, ['kind']),
  },
  {
    name: 'list_schedules',
    description: 'Botの自動実行予定を一覧する。after_turnは対象Botのターン終了待ちとして表示される。botId省略時は自分。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1, description: '対象Bot ID。省略時は自分。' } }),
  },
  {
    name: 'remove_schedule',
    description: 'Botの自動実行予定を削除する。botId省略時は自分。',
    inputSchema: objectSchema({
      id: { type: 'string', minLength: 1 },
      botId: { type: 'string', minLength: 1, description: '対象Bot ID。省略時は自分。' },
    }, ['id']),
  },
]

// SEC-173(a): a remote seat or a fork acts on its own Bot only, and a fork never stores a command (it runs sh -c in a Bot project).
function assertScheduleCaller({ registry, from, args, fork }) {
  const limited = fork || Boolean(registry.get?.(from)?.terminalId)
  if (limited && args.botId !== undefined && args.botId !== from)
    throw Object.assign(new Error('SCHEDULE_FOREIGN_BOT_FORBIDDEN'), { code: 'SCHEDULE_FOREIGN_BOT_FORBIDDEN', status: 403 })
  if (fork && (args.command !== undefined || args.template !== undefined))
    throw Object.assign(new Error('SCHEDULE_COMMAND_FORK_FORBIDDEN'), { code: 'SCHEDULE_COMMAND_FORK_FORBIDDEN', status: 403 })
}

// A seat clone touches only the schedules of the tasks it holds (seat-clones README §3): the given and the stored connect both.
async function assertCloneSchedule({ registry, from, args, clone }, given) {
  if (!clone) return
  const own = connect => Boolean(connect) && clone.taskKeys.includes(`${connect.project}/${connect.plan}/${connect.task}`)
  const stored = args.id ? (await registry.listSchedules(from)).find(schedule => schedule.id === args.id) : null
  if ((args.botId ?? from) !== from || (given ? !own(args.connect) || stored && !own(stored.connect) : !own(stored?.connect)))
    throw Object.assign(new Error('CLONE_MAIN_MUTATION_REFUSED'), { code: 'CLONE_MAIN_MUTATION_REFUSED', status: 403 })
}

export const scheduleToolHandlers = {
  async set_schedule({ registry, from, args, fork, clone }) {
    assertScheduleCaller({ registry, from, args, fork })
    await assertCloneSchedule({ registry, from, args, clone }, true)
    const { botId = from, ...schedule } = args
    if (schedule.template) {
      if (schedule.command !== undefined) throw new Error('SCHEDULE_ACTION_INVALID')
      if (schedule.until !== undefined && schedule.until !== schedule.template.until) throw new Error('SCHEDULE_UNTIL_INVALID')
      delete schedule.until
      schedule.command = expandTemplate(schedule.template)
    }
    return { schedule: await registry.setSchedule(botId, schedule) }
  },
  async list_schedules({ registry, from, args }) {
    return { schedules: await registry.listSchedules(args.botId ?? from) }
  },
  async remove_schedule({ registry, from, args, fork, clone }) {
    assertScheduleCaller({ registry, from, args, fork })
    await assertCloneSchedule({ registry, from, args, clone }, false)
    await registry.removeSchedule(args.botId ?? from, args.id, { removedBy: from })
    return { removed: args.id }
  },
}
