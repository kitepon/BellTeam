# 運営の通知中継

Owner: Mika (the usage module; notifications are hers; Tronie ruling 2026-11-27, task o-bt-push-relay). The OS parts of the production host (unit, user, Caddy route, access to the caller socket) are Emma's; the code under `services/notifications` and its `src/` files are listed in the usage module's `module.json`.

利用者のコンテナはAPNsの秘密鍵を持たず、利用者のサーバーが通知をこのサービスへ送る。**購読や課金の確認はしない**（a540-form、クライアントだけで課金を確かめる形、オーナー2026-11-23）。サービスは運営のAPNs・FCMの鍵を持つだけで、要求の形（端末トークン、接続先、通知の文面）が正しければ送る。旧い形のサーバーが付ける `ticket`・`signedTransaction`・`proof` は読まずに捨てる（無くてもよい）。APNsの要求は `{device,payload,id}`、FCMの要求は `{device,id,message}`。

```mermaid
flowchart LR
  S["利用者のサーバー"] -->|"POST /v1/notifications/send {device,payload,id} / fcm/send {device,id,message}"| R["中継 relay.mjs: 形の検査だけ、状態なし、課金確認なし"]
  R -->|"運営のAPNs鍵（起動時に1回読む）"| A["APNs"]
  R -->|"運営のFCM鍵（任意）"| F["FCM"]
  A --> P["利用者の端末"]
  F --> P
```

一つの通知が運ぶもの: 端末トークン、利用者のサーバーのアドレス、通知の見出しと短い文面（メンバー名・ルーム名と定型の一言）、メンバーID・ルームID・メッセージIDの識別子。会話本文・秘密入力値・課金情報・Appleの鍵は含めない。中継は保存も再試行もしない。

追加の利用者ID・端末台帳・配送キューは持たず、失敗の再試行もしない。端末登録は利用者のコンテナが既存の保存先で所有する。サービスのエラーはコンテナへ返し、既存の通知診断へ記録する。会話本文・秘密入力値・Appleの鍵は通知の送信データへ含めない。

## 起動

リポジトリ直下で `npm ci` し、`node services/notifications/index.mjs` で起動する。運営のHTTPS公開先からこのNode.jsサービスへ転送する。`HOST` と `PORT` はNode.jsの待受設定に使う。

`BELLTEAM_APNS_DIRECTORY` は運営が保存した `config.json` のあるディレクトリを指定する（`.p8` ファイルは置かない）。形式は [APNs設定](../../docs/push-notifications.md) の中継の節と同じ。鍵は鍵ごとに `{keyId, sign}`（認証仲介の項目名。2026-11-28：鍵のfileも `reference` も1Passwordも無い。署名は下の「本番の鍵の渡り方」）だけ。鍵を替える時は `config.json` を書き換えてサービスを再起動する。中継はApple・Googleの課金の鍵もkKeyも持たない。鍵と環境変数の値をリポジトリや利用者向けイメージへ含めない。

利用者は追加機能の通知設定へこのサービスのルートURLを登録する。通知設定の変更時は `GET /v1/notifications/status` で実接続とAPNsの設定済み環境を確認する。`POST /v1/notifications/send` は `{signedTransaction,device,payload,id}` を受け取る。`device` と `payload` は `src/push-notifications.mjs` の共通実装が生成する。

BellTeamは `await notifications.configure({enabled,relayUrl})` で保存済み設定を起動時と変更時に反映する。2026-11-27：直送は無い。relayURLが空なら何も送らない（通知ONで空の旧い保存は起動時にOFFへ直る）。画面でOFFを保存すると次回起動もOFFを守る。空の公開volumeは未設定・OFFから始まる。relayの接続確認と送信の失敗は `notifications.status().error` と既存の `SERVER_PUSH_FAILED` 診断へ残す。

## 運営の公開先

本番の中継は `https://bellteam-push.kitepon.dev`（main-server の独立したサービス `bellteam-push`、`HOST=172.18.0.1`、`PORT=18920`、Cloudflare Tunnel と Caddy の先）。購読の確認はせず、旧形の証明は無視する。`GET /v1/notifications/status` は認証なしで、署名の準備ができていれば200（運営の死活確認に使う）。APNsの鍵は持たず、署名は認証仲介モジュールがする（下の「本番の鍵の渡り方」）。再配置は main の `services`・`src`・パッケージ定義を `/home/kite/bellteam-push` へ置いて `npm ci --omit=dev` し、再起動を依頼する。`BELLTEAM_TICKET_CHECK_URL` はもう使わない（設定が残っていても読まない）。

## 本番の鍵の渡り方 (key use, 2026-11-28: the key never leaves the auth module)

The relay holds no APNs key at all. It builds the ES256 JWT (header `{alg, kid}`, claims `{iss: teamId, iat}`) itself and asks the auth-mediation module to sign the signing input: over its caller socket (F15 in [auth-mediation](../../docs/architecture/modules/auth-mediation/README.md), "Caller sockets": the relay sends the line `{"op":"sign","name":<item>,"data":<base64 bytes>}` itself and reads `{"outcome":"granted","data":<base64 signature>}`; no `auth` client, no cwd, no exec). What comes back is a 64-byte raw r||s signature, never the key.

```mermaid
flowchart LR
  R["relay: APNsProvider (unit bellteam-push, user bellteam-push)"] -->|"line {op:sign, name:apns-bellteam-push, data: signing input}"| H["callers/bellteam-push/bellteam-push.sock (the socket is the identity; only the service user and kite can open it)"]
  H --> M["auth-mediation module: grant for the caller unit, item 'signkey apns-bellteam-push' (sign_key PEM, sign_alg ES256) in 開発工場・認証仲介"]
  M -->|"signature only (64 bytes, base64)"| R
  R -->|"JWT = input + signature, about every 50 minutes, one pending sign per environment"| A["api.push.apple.com"]
```

| Step | Contract |
| --- | --- |
| Config | `/etc/bellteam-push/config.json`: `keys.<env> = {"keyId": "<10 chars>", "sign": "<item name>"}` (`file` is gone; no key file, tmpfs file, symlink or pre-start key script). `BELLTEAM_AUTH_CALLER_SOCKET` names the caller socket path and is required (no shipped default; unset stops the start with `APNS_SIGN_SOCKET_UNSET` / `FCM_SIGN_SOCKET_UNSET`). On the production host the unit drop-in `/etc/systemd/system/bellteam-push.service.d/auth-caller.conf` sets `Environment=BELLTEAM_AUTH_CALLER_SOCKET=/run/bellteam-auth-caller/bellteam-push.sock` and binds the protected folder read-only (`BindReadOnlyPaths=/var/lib/bellteam/auth-caller-sockets/bellteam-push:/run/bellteam-auth-caller`); the host owner (Emma) keeps it. |
| Item and grant | Sakura keeps the item (`signkey <name>`, lower-case fields `sign_key` = the APNs `.p8` PEM, `sign_alg` = `ES256`) and the grant (unit = the socket's path inside the BellTeam container, `/srv/bellteam/shared/tools/auth-mediation/callers/bellteam-push/bellteam-push.sock`, command `signkey <name> sign`). The value is never in this repository, the unit text, an env file or the relay's memory. |
| Start | `APNsProvider.create` signs the first token of every configured environment, so a missing grant or a module that is down stops the start (exit, systemd retries; `RestartSec=900` and `StartLimitBurst=3` per 2 h stay). Self-exit: the grant or the module comes back and the next retry starts. |
| Running | A token is made once per environment and reused for 3000 s; concurrent sends share one pending sign. A sign that fails (`APNS_SIGN_REFUSED` when the module says no, `APNS_SIGN_FAILED` for anything else: no answer within 10 s, bad output, a signature that is not 64 bytes) fails that send with the fixed code and is not kept: the next send signs again. |
| Exposure | The relay process, the host, the unit text and the logs hold no key. The caller socket is the only door: the module creates it 0660, and the folder `callers/bellteam-push` is prepared once by Emma on the host (`chgrp bellteam-push`, `chmod 2750`, owner kite), so only kite and the service user (uid 993) can open it; the module never changes that folder's mode again. `AF_UNIX` and a read-only `/home` in the unit are enough to connect. The signature and the signing input are not logged; the module audits caller, item name, action and outcome only. |

## Android（FCM）

`BELLTEAM_FCM_DIRECTORY` に運営のFirebaseの設定 `config.json` を置く。形は `{"serviceAccount":{"project_id":…,"client_email":…,"sign":"<認証仲介の項目名>"}}`（秘密なし。署名はAPNsと同じ呼び口 `bellteam-push.sock` へ `{op:sign}` で頼み、項目 `signkey <name>` は `sign_alg` RS256、許可は `signkey <name> sign`。鍵はホストに置かない。2026-12-02）。起動時には署名せず、最初のAndroid送信で署名する。断られれば `FCM_SIGN_REFUSED`、答えが無い・形が違えば `FCM_SIGN_FAILED` でそのAndroid送信だけが失敗し、APNsと中継は動き続ける。旧形 `{"serviceAccount":{"file":…}}`（鍵のJSONを置く）も読めるが、鍵をホストに置くので使わない。これを置くと、`POST /v1/notifications/fcm/send` が有効になり、`GET /v1/notifications/status` に `android:true` が付く。無ければ従来の応答のまま。`{device,id,message}` を受け取って送る（`proof` は読まない）。`message` は閉じた形（利用者の端末のtokenとserver、固定チャンネル）だけを通す。Appleの経路は変えない。

## 検証の根拠

APNsの認証キーと送信ヘッダーはAppleの [token-based connection](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns) と [notification requests](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns) に従う。

自動試験は `node --test test/push-notifications.test.mjs test/notification-relay.test.mjs`。実際のApple照会、公開relayへの接続、端末の通知表示は未確認。
