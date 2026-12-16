// Seats never change cloudflare: it is the live Cloudflare Access authorizer, saved only by the Owner's HTTP setup route (SEC-173 b).
const SEAT_FEATURES = ['routing', 'callBridge', 'diagnostics', 'notifications']

export function usageTools(objectSchema) {
  return [
    {
      name: 'get_settings',
      description: 'BellTeamの追加機能の設定と有効状態を取得する。秘密の値は返さない。',
      inputSchema: objectSchema({}),
    },
    {
      name: 'update_settings',
      description: 'BellTeamの追加機能を設定する。秘密の値は引数へ書かずrequest_secretのtoolId=bellteam-settingsで提出されたsecretRequestIdを渡す。未設定の機能は無効のままにできる。',
      inputSchema: objectSchema({
        featureId: { type: 'string', enum: SEAT_FEATURES },
        enabled: { type: 'boolean' },
        values: objectSchema({
          url: { type: 'string' }, teamDomain: { type: 'string' }, audience: { type: 'string' },
          publicUrl: { type: 'string' }, relayUrl: { type: 'string' },
        }),
        secretRequestId: { type: 'string', description: '自分が依頼し、利用者が提出済みの秘密入力依頼のID。' },
      }, ['featureId']),
    },
    {
      name: 'complete_setup',
      description: '案内役が利用者と初期設定の完了に合意した時に呼ぶ。Webは引き続き無料で利用でき、Web以外のアプリは通常利用の購読（どの購入元でも同じサーバーの全アプリで有効）を案内する。',
      inputSchema: objectSchema({}),
    },
    {
      name: 'request_secret',
      description: 'ユーザーへトークン・パスワードの専用入力カードを出す。出す前に、まずサクラ（bot-a5022c62、認証仲介）がその資格を持つか用意できるかを確かめる。サクラが持つ・用意できる資格は頼まない。依頼が要らなくなったら、すぐcancel_secret_requestで取り下げる。秘密の値や1Password参照をこの道具の引数へ書かない。カードは保存値または1Password参照を受け付ける。1回だけ使う値（ログインコードなど）はoneTime=trueにする。その値は保存されず、承認済み窓口で1回解決すると消える。登録・取消後に通知が届く。利用するプログラムには秘密入力の承認済み窓口から解決値を直接渡し、値や参照を会話・ログ・Gitへ出さない。',
      inputSchema: objectSchema({
        toolId: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,63}$', description: '利用するツールのID（例: github）' },
        label: { type: 'string', minLength: 1, maxLength: 80, description: '入力する項目名（例: GitHubトークン）' },
        message: { type: 'string', minLength: 1, maxLength: 1000, description: 'ユーザーへの依頼文。必要な理由・用途を書く。秘密の値を書かない。' },
        roomId: { type: 'string', description: 'ルームで依頼するときだけ、そのルームID' },
        oneTime: { type: 'boolean', description: '1回だけ使う値ならtrue。保存せずメモリだけに置き、最初の解決で消す。1Password参照は受け付けない。' },
      }, ['toolId', 'label', 'message']),
    },
    {
      name: 'get_secret_request',
      description: '自分が依頼した秘密情報入力の状態と、保存値の場合は登録済みの保存先を確認する。値・1Password参照は返さない。',
      inputSchema: objectSchema({ requestId: { type: 'string' } }, ['requestId']),
    },
    {
      name: 'cancel_secret_request',
      description: '自分が依頼した秘密情報入力を取り下げる。依頼が要らなくなった（サクラから得られた、用途が消えた等）ら、すぐに呼んで古いカードを残さない。要らなくなった依頼のカードを、オーナーの手を借りずに片付ける時に使う。入力済みの依頼なら、保存した値（1Password参照の記録も）をその場で消し、以後のuse_secretは断られる。画面のカードは「取消」になる。取消済みの依頼と、ほかのBotの依頼は取り下げられない。値は扱わない。',
      inputSchema: objectSchema({ requestId: { type: 'string' } }, ['requestId']),
    },
    {
      name: 'use_secret',
      description: '自分が依頼し、利用者が入力済みの秘密の値を使う。BellTeamが自分の席（自分のプロジェクト、env.sh込み）でcommandを起動し、値を標準入力へ渡してEOFを送る。値は引数・結果に出ない。結果は終了コードと出力で、出力に混ざった値は[secret]に伏せる。oneTimeの値はこの1回で消える。まだ入力されていない依頼はSECRET_REQUEST_PENDINGで断られる（入力を待つ。作り直さない）。取消・使用済みの依頼はSECRET_REQUEST_CLOSED。シェルを通す時はcommand=/bin/sh、args=["-c","..."]にして値を標準入力から読む。',
      inputSchema: objectSchema({
        requestId: { type: 'string', description: '自分が依頼し、入力済みの秘密入力依頼のID。' },
        command: { type: 'string', minLength: 1, description: '起動するプログラム（例: /usr/bin/gh）。PATH上の名前も使える。' },
        args: { type: 'array', maxItems: 256, items: { type: 'string' }, description: 'プログラムの引数。秘密の値を書かない。' },
      }, ['requestId', 'command']),
    },
    {
      name: 'ask_owner',
      description: 'オーナーに裁定や選択を求める時、選択肢のカードをオーナーとの会話画面へ出す。オーナーは選択肢を押すか、allowOtherがtrueなら文章で答える。答えは次のオーナーからのメッセージとして届く。',
      inputSchema: objectSchema({
        question: { type: 'string', minLength: 1, maxLength: 2000, description: '尋ねること。判断に要る背景も短く書く。' },
        options: { type: 'array', minItems: 2, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 200 }, description: '選択肢。重複しない文で2〜8個。' },
        allowOther: { type: 'boolean', description: '選択肢以外の答えを文章で受け付けるか。既定はtrue。' },
      }, ['question', 'options']),
    },
  ]
}

export const usageToolHandlers = Object.freeze({
  get_settings: ({ getSettings }) => getSettings(),
  update_settings: ({ args, from, updateSettings }) => {
    const { featureId, ...input } = args
    // The schema enum is advisory to a seat client; refuse here so a forged featureId cannot reach the Owner-only settings.
    if (!SEAT_FEATURES.includes(featureId)) throw Object.assign(new Error('SETTINGS_FEATURE_OWNER_ONLY'), { code: 'SETTINGS_FEATURE_OWNER_ONLY', status: 403 })
    return updateSettings(featureId, { ...input, botId: from })
  },
  complete_setup: ({ from, completeSetup }) => completeSetup({ botId: from }),
  request_secret: ({ args, from, requestSecret }) => requestSecret({ ...args, botId: from }),
  ask_owner: ({ args, from, askOwner }) => askOwner({ ...args, botId: from }),
  get_secret_request: async ({ args, from, getSecretRequest }) => {
    const result = await getSecretRequest(args.requestId)
    if (result.request.botId !== from) throw new Error('SECRET_REQUEST_NOT_FOUND')
    return result
  },
  cancel_secret_request: ({ args, from, cancelSecretRequest }) => cancelSecretRequest(args.requestId, from),
  // The internal HTTP binds the user to the resolved seat; no botId travels in the body.
  use_secret: ({ args, useSecret }) => useSecret(args.requestId, { command: args.command, args: args.args ?? [] }),
})
