// Seat MCP tool for Bot calls. The facade (Molly) fills cwd with the seat's project root when the Bot gives none.
export function authMediationTools(objectSchema) {
  return [{
    name: 'auth_exec',
    description: '許可された固定のコマンド1つを、秘密を渡して実行し、終了コードと出力を返す。commandは許可されたコマンドの語そのもの（例: ["gh","release","list","-R","owner/repo"]）で、これでどの秘密を使うかが決まる。argsは実行時に後ろへ足す引数で、許可の判定には使わない。秘密の値は引数にも結果にも出ない（出力に混ざった値は[redacted:名前]に伏せる）。許可が無い・止められている・登録が無い時は、秘密を読まずに断る。標準入力は使えない。',
    inputSchema: objectSchema({
      command: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string', maxLength: 1024 }, description: '許可されたコマンドの語。許可の名前と一字一句同じにする。' },
      args: { type: 'array', maxItems: 256, items: { type: 'string', maxLength: 8192 }, description: '実行時に後ろへ足す引数。許可の判定には使わない。' },
      cwd: { type: 'string', description: '実行する場所。自分のプロジェクトの中。省略すると自分のプロジェクトの根。' },
      timeout_sec: { type: 'integer', minimum: 1, maximum: 3600, description: '最大の実行時間（秒）。既定600。' },
    }, ['command']),
  }, {
    name: 'auth_direct_entry',
    description: '登録済みのサインイン先1つへ、Appleの自動入力（AutoFill）の拡張機能から、パスワードを秘密のまま入れさせる。device・account・fieldは登録済みの不透明なIDで、URL・入力文字・送信指定は渡せない。許可（direct-entry <device> <account> <field>）が1回分あり、拡張機能が同じ画面で選ばれた時だけ入力され、結果は状態だけ（denied, unavailable, target_mismatch, indeterminate, human_required, entered, verified）。秘密の値はどこにも出ない。入力は送信でも成功確認でもなく、確認は別に行う。',
    inputSchema: objectSchema({
      device: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$', description: '登録済みの端末ID。' },
      account: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$', description: '登録済みのアカウントID。' },
      field: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$', description: '登録済みの入力欄ID（パスワード欄）。' },
    }, ['device', 'account', 'field']),
  }]
}

export const authMediationToolHandlers = Object.freeze({
  // The internal HTTP binds the caller to the resolved seat; no Bot ID travels in the arguments.
  // The status-only operation (F26). The seat's Bot ID comes from the transport; no other identity travels in the arguments. Without the facade call it answers unavailable and never runs auth_exec.
  auth_direct_entry: ({ args, from, authDirectEntry }) => authDirectEntry ? authDirectEntry({ botId: from, device: args.device, account: args.account, field: args.field }) : { status: 'unavailable' },
  auth_exec: ({ args, from, authExec }) => authExec({ botId: from, command: args.command, args: args.args ?? [], cwd: args.cwd, timeoutSec: args.timeout_sec }),
})
