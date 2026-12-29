# Data retention and archive (design; phase 1 cache pruning implemented)

Owner module: runtime (Molly). Charts: `feat-data-retention-archive-20261230`, earlier `chore-home-bell-retention-20261228`. Replaces `home-retention.md`.
Status: everything except [Implemented today](#implemented-today) is a design awaiting Eternity's audit and the [Owner questions](#open-owner-questions).

Ruled by Trony (2026-12-30): an existing install deletes nothing until the user chooses; the main NAS destination is an SMB server entered in Settings, a mounted folder is the second choice; `throughline.db` stays outside; whole idle work folders are a class in move mode only.

## Owner decision (2026-12-30 JST)

1. Old BellTeam data is deleted automatically past a threshold. This is the default and needs no outside service.
2. A user with a NAS or Google Drive can move old data there instead of losing it. Both are built; the feature is complete only with both.
3. Thresholds and destination are chosen in Settings.

One policy, one mover. Each data owner lists its expired items through a port and stays the only writer of its data.

## Function and data flow

```mermaid
flowchart LR
  S["Settings (Web, Apple, Windows, Linux, Android)"] -->|Owner-only HTTP| P["retention: policy"]
  P --> M["retention: mover (one run at a time)"]
  T["daily timer, Body start, policy saved, run now"] --> M
  M <-->|list / export / remove / restore| O["data owner ports: chat, transcripts, projects, workdirs, audit, lattice"]
  A["seat: restore_work_folder"] -->|own folders only| M
  M <-->|copy, verify, fetch| R["rclone (child process)"]
  R --> N1["SMB share on a NAS (main)"]
  R --> F["mounted folder (second choice)"]
  R --> G["Google Drive (drive.file)"]
  M --> I["state/retention: policy.json, index.jsonl, rclone.conf"]
  M --> N["Owner notification: destination unavailable, disk low"]
```

| State | Writer | Where |
| --- | --- | --- |
| Policy: mode, destination, days per class | retention | `state/retention/policy.json` (0600) |
| Index of moved items (destination id, class, item id, digest, size) | retention | `state/retention/index.jsonl`; each item also has a manifest beside it at the destination |
| Drive token, SMB password | retention | `state/retention/rclone.conf` (0600, directory 0700); never returned by HTTP, never logged, never on a command line |
| The data itself | its owner only | unchanged |

## Data classes

| Class | Owner (writer) | Item | Delete mode | Move mode | Default days |
| --- | --- | --- | --- | --- | --- |
| `chat`: machine-stream records and their copies in the room logs | conversation (N102) | one Bot, one UTC day | yes | yes | 90 |
| `transcripts`: Codex sessions, Antigravity families, Claude sessions | runtime | one session or family | Codex and Antigravity only; Claude keeps its own expiry | yes | 30 |
| `projects`: regenerable files in Bot project folders | runtime | one directory | yes | deleted, never moved | 14 unused |
| `workdirs`: one whole folder `bots/<id>/work/<name>` | runtime | one folder | no, never | yes | 14 unused |
| `audit`: auth-mediation request day files | auth-mediation (Rai) | one closed day file | unchanged: the module expires them at 90 days | copied before expiry | fixed by the module |
| `lattice`: finished, archived plans | Lattice Store (Ludmilla), commands (Alice) | one plan with its notes | yes | yes | 90 after finish |

A class whose owner has not shipped its port is not listed in Settings and nothing of it is touched. Products keep running standalone.

### Sizes and expected effect

| Data | Measured | Effect of the default |
| --- | --- | --- |
| machine-stream | 36.8G, 437 files, about +0.9G a day, oldest 2026-11-21 (12-29) | Nothing yet at 90 days. Estimate (days x daily growth): steady state about 80G at this install's rate, about 27G at 30 days |
| Codex sessions | 12G, 11.1G older than 30d (12-28) | at most 11.1G, less what fails the conditions |
| Antigravity | 22G (12-29); 0 freeable at 30d, 1.1G at 7d | about 6.5G once today's files age; 8 to 11.6G never qualifies for deletion (move mode takes it) |
| Claude sessions | 24G, none older than 30d (12-28) | none: Claude Code already expires at 30d |
| projects (inside `bots/`, 265G) | node_modules 33.1G, .cache 24.2G, target 10.3G, .venv 2.2G, .next 1.9G (12-30, Trony) | at most about 72G; the unused share is not measured |
| workdirs (`bots/*/work`, 2,120 folders, 123.1G) | untouched > 7d: 1,559 folders 39.3G; > 14d: 29.8G; > 30d: 12.8G (12-30, Trony; reads are not seen) | move mode, 14d: about 29.8G, overlapping the regenerable files counted in `projects`; delete mode: none |
| lattice | copy of 12-29: 6.4G, 95% finished plans | not estimated: no saving is counted on compaction (the large 5.3G plan is already compacted; about 4.5G of it is sealed journal files, being measured in `lattice/archived-plan-compact-20261230`) |
| audit | 12.7G before its retention shipped | already bounded |

Not measured: `state/` is 59G, so about 22G is outside machine-stream (direct log, room logs, images, others). Slice S0 measures it by owner before anything is added to a class. Not in scope: `.git` (36.3G), `dist` (5.0G, can hold a deliverable), about 150G of unclassified project files (classified in S0, before the `projects` period is final), `throughline.db` (18G; decided to stay outside: it is the memory that makes deleting transcripts acceptable), Codex `thread_history`, Grok and Cursor stores.

## Policy

```json
{ "version": 1, "mode": "unchosen | delete | move", "destination": null,
  "days": { "chat": 90, "transcripts": 30, "projects": 14, "workdirs": 14, "lattice": 90 } }
```

A user can change the mode, the destination, and each class's days (7, 14, 30, 90, 180, 365 or never). Before saving a shorter period or `delete`, Settings shows how much the next run removes (preview from the owners' lists) and asks for confirmation.

| Mode \ event | feature starts, no policy file | Owner confirms delete | Owner saves a ready destination | Owner removes destination | policy file unreadable |
| --- | --- | --- | --- | --- | --- |
| (none) | stored chat exists: `unchosen`; otherwise `delete` | - | - | - | - |
| `unchosen` | - | `delete` | `move` | `unchosen` | `unchosen` |
| `delete` | - | `delete` | `move` | `delete` | `unchosen` |
| `move` | - | `delete` | `move` | `unchosen` | `unchosen` |

- The first choice is written at once and never recomputed. So an existing install deletes nothing after the update until the Owner chooses; a new install deletes by default and onboarding says so.
- `unchosen` removes nothing. What expires today (Claude 30d, auth-mediation audit, phase 1 caches) keeps expiring in every mode.
- `unchosen` is left by saving Settings. An unreadable policy is replaced by the next save.

## Owner port

Every data owner implements these; only the owner touches its files.

| Function | Input / output | Rule |
| --- | --- | --- |
| `list({before, mode})` | `[{item_id, bytes, newest_at, label}]` | only items the owner may safely remove in that mode; anything unknown is left out |
| `export(item_id, dir)` | `{files, digest}` | complete copy, unchanged content; no write to the source |
| `remove(item_id, {digest, mode})` | `removed`, `gone` or `changed` | `changed` when the source no longer matches `digest`: nothing removed. Idempotent. In delete mode there is no digest and the owner rechecks its conditions |
| `restore(item_id, dir)` | `restored` or `present` | idempotent; never overwrites newer data |

`item_id` is derived from the content's identity (class, Bot or plan, day or session), so a rerun names the same item.

### chat (N102)

- Expired: records with `at` older than the limit, except the newest 2000 records of each Bot (`WINDOW_RECORDS`: the chat is never empty and the cursor stays) and records of a request that is still pending.
- `remove` rewrites the file without those records under `withMachineStreamWriteLock` and renames atomically. `seq` is not renumbered. The matching rows leave the room logs in the same call.
- Required change: paging must treat the first record in the file as the start even when its `seq` is above 1.
- Stored lines are moved as they are. Lossy slimming is not part of this design (the revert of PR #4888 is on `clone/e7137b96640a-revert-4888`, not in `main` at design time).
- Loses in delete mode: chat older than the limit leaves the Bot and room screens. Saved quotes stay.

### transcripts (runtime)

Common: aged by file mtime; not a `vendor_session_id` of any seat (running, hibernated or vanished), read from an aiterm list that reports what it could not read: any unreadable record removes nothing; rechecked immediately before each removal.

- Delete mode also needs Throughline `captured` = `yes`, or `not_applicable` with `own_summary_run` or `empty` (0.29.0 or later; `partial`, `no`, `unknown` keep). Move mode does not need it: nothing is lost.
- Antigravity: the unit is the family listed by `agy conversations clean --dry-run <id>` (subagents cascade; every member must pass; unparsable output keeps). Remove with `agy conversations clean --yes <id>` (flags first; one id per call; 30s timeout, then killed and awaited), then `brain/<id>/.system_generated` of each member. A `brain/<id>` left without its conversation is its own family.
- Antigravity delete mode loses: resume, images, subagent logs, output of background tasks that wrote no file, thinking and image rows.
- Codex: `codex delete --force <UUID>` per account slot; no direct SQLite edits. Sessions not started by BellTeam are kept in delete mode. Unverified: effect on `thread_history_1.sqlite`, forks and account slots; test on a scratch `CODEX_HOME` before implementation is accepted.
- Claude: in move mode only, BellTeam writes `cleanupPeriodDays` = 36500 in every account slot so that it is the only remover, and removes a session file after its verified copy. In the other modes the setting is left alone ([Claude Code's](https://code.claude.com/docs/en/claude-directory) default is 30).
- `restore` puts the files back. A cleaned Antigravity or deleted Codex session may not be listed as resumable again; Settings says "restored as files".

### projects (runtime)

Deleted without a copy, because a tool rebuilds them. A directory qualifies only when its row below matches, nothing in the enclosing project outside these directories changed for the period, no process has its working directory inside, and, inside a git repository, it is ignored and holds no tracked file. Symlinks are never followed.

| Directory | Must also exist |
| --- | --- |
| `node_modules` | sibling `package.json` and a lockfile |
| `target` | `CACHEDIR.TAG` inside and sibling `Cargo.toml` |
| `.venv` | `pyvenv.cfg` inside and a sibling lockfile or `requirements.txt` |
| `.next` | sibling `package.json` |
| `bots/<id>/.cache/<tool>` | - |

Never removed: repositories, clones, `.git`, `dist`, unpushed or untracked work. A clean and pushed clone could be removed safely, but nothing records that a Bot has finished with one, so this design leaves clones. Finished seat clones are already removed by seat-clones. Loses: the next build or install takes longer and needs the network.

### workdirs (runtime)

Move mode only; delete mode and `unchosen` never touch a work folder. The item is the whole folder, including `.git`, unpushed and untracked files, so nothing is lost.

- Qualifies when no file inside changed for the period, and none of these holds: a process has its working directory or an open file inside; it is a linked git worktree, or its repository has linked worktrees; its path appears in the Bot's `environment/env.sh`, `setup.sh` or an active command schedule (moving it would break them).
- `export` writes one `<name>.tar.zst` (modes, symlinks and hard links kept; plain files on SMB would lose them) plus a manifest of path, size, mtime, mode and link target. It needs free space up to the folder's size; without it the item is skipped and the status says so.
- `remove` renames the folder to `work/.retention-removing-<item>`, rechecks processes and the manifest against it, then deletes; any difference renames it back (`changed`). After a restart, a folder left with that name goes through the same recheck.
- The seat learns it from `work/<name>.moved.md`, written beside the old place: when, where to, size, branches with unpushed commits, and how to call it back. `docs/bot-environment.md` says the same once.
- The seat calls it back with the BellTeam MCP tool `restore_work_folder(name)`, limited to its own folders (identity from the seat header). `restore` answers `present` when the path exists again and never overwrites; after a successful restore the note is removed.

Developer Cloud's archive engine is not reused (facts as Trony reported them from Marciana; its code was not read): it reaches an SMB NAS or a folder but not the Google Drive API, and its automatic restore needs FUSE, which the Body container does not have. The same mover and rclone do the work; `tar.zst`, verify, then delete is the same method.

### audit (Rai) and lattice (Ludmilla, Alice)

- audit: `list` returns closed `request` day files; `remove` removes nothing (the module's own expiry is the only remover). `permanent` and `poll` lines do not leave. If the destination stays away past 90 days those days expire unarchived, and the status says which.
- lattice: the Store stays the only writer (moving its folders from outside can drop plans from its index). First, without any policy: compaction reaches archived plans (lossless). Then the port: list archived plans with size and finish time; export plan and notes with digests; mark stored elsewhere and keep the index entry; bring back; delete. While away, that plan's details and history are not readable; connections still answer.

## Mover

Per item, in move mode: export, copy, verify, record, remove. Delete mode: list, remove. The record (`index.jsonl`, fsynced) is written before `remove`. Export uses a scratch directory on the data disk, removed after each item and at start; one item at a time.

| State \ event | trigger (timer, start, save, run now) | step succeeds | step fails | destination check fails | policy saved | Body restart |
| --- | --- | --- | --- | --- | --- | --- |
| Idle | mode `unchosen`: Idle; else Listing | - | - | - | Listing or Idle by mode | Idle |
| Listing | unchanged | move: Exporting; delete: Removing; no item: Idle | class skipped, next class | Idle (unavailable) | Idle, then new run | Idle |
| Exporting | unchanged | Copying | item skipped, Listing next | Idle (unavailable) | Idle, then new run | Idle; scratch removed |
| Copying | unchanged | Verifying | item skipped, source kept | Idle (unavailable) | rclone stopped and awaited; Idle, then new run | Idle; partial copy overwritten next run |
| Verifying | unchanged | Recording | mismatch: item skipped, source kept | Idle (unavailable) | Idle, then new run | Idle; next run copies and verifies again |
| Recording | unchanged | Removing | item skipped, source kept | (not checked) | finish record, Idle, then new run | Idle; next run repeats from export |
| Removing | unchanged | next item | `changed` or error: item kept, next item; exported again next run | (not checked) | finish this item, Idle, then new run | Idle; `remove` is idempotent |

A digest recorded and verified for an unchanged source is not copied again. The timer runs once a day. A missing destination stops only the classes that move; `projects` runs without one.

### Destination unavailable and a full disk

Nothing is removed in any class that moves. The Owner is told once when the destination becomes unavailable, and again when free space falls below 10%. Settings shows the last successful run, bytes waiting and free space. The next timer run retries. BellTeam never switches to delete by itself: if the disk fills, saving data fails, and the choices are to reconnect, pick another destination, or confirm delete.

## Destinations

The copy tool is [rclone](https://rclone.org/) (MIT), a pinned release checked by sha256 in the image: it already does all three destinations, and verification (`check`; SMB offers no file hash here, so it runs with [`--download`](https://rclone.org/commands/rclone_check/), which reads the copy back). restic was not chosen: it is a snapshot repository with its own forget and prune, while this needs single items moved and fetched. Own code would have to reimplement resumable upload and verification.

| | SMB server (main NAS path) | Mounted folder (second choice) | Google Drive |
| --- | --- | --- | --- |
| Setting | server name or IP, share, folder, user, password | a folder path the Body can reach | sign in with Google |
| Reach | rclone's [SMB backend](https://rclone.org/smb/) over the network; no host work | `compose.yaml` gets `${BELLTEAM_ARCHIVE_DIR:-./runtime/archive}:/srv/bellteam-archive` with `rslave` propagation; the user mounts the NAS there | OAuth device flow |
| Check before every run | sign-in and `bellteam-archive.json` with the destination id written at setup; missing or different = unavailable | the same marker (an unmounted share shows an empty local folder) | token refresh and the same marker |
| Stored as | readable files | readable files | readable files |

SMB password: kept in `rclone.conf` in rclone's [obscured form](https://rclone.org/commands/rclone_obscure/), which is not encryption, so the 0600 file is the protection (the same as the Drive token). Setup passes it to `rclone obscure -` on stdin. Settings can replace it, never read it. A name that only mDNS or NetBIOS resolves may not resolve inside the container; Settings says to enter the IP address then. SMB protocol versions, transport encryption and old NAS models are not verified; S2 tests them on a real NAS.

### Google Drive (read from Google's documents 2026-12-30)

- [Device flow](https://developers.google.com/identity/protocols/oauth2/limited-input-device) suits a headless Body: the screen shows a code and a URL. For Drive it allows only `drive.file` and `drive.appdata`. Client type "TVs and Limited Input devices"; polling needs client id and secret, so the product carries them.
- [`drive.file`](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) is non-sensitive: the app sees only files it created. No restricted-scope verification or security assessment.
- The OAuth app must be in production: a Testing app's [refresh token expires in 7 days](https://developers.google.com/identity/protocols/oauth2).
- [Brand verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/brand-verification): verified domain, public home page, privacy policy on the same domain.
- The Body runs the device flow itself and hands rclone the token. With `drive.file`, a different client id cannot see files already uploaded: the client id must not change.
- No token or content passes through our servers.
- Files stay private to the user's account: BellTeam never creates a share link or a permission.
- BellTeam adds no encryption of its own (Owner, 2026-12-30): Drive encrypts in transit and at rest behind the user's account, and a key of ours would add a way to lose the archive.

### Destination state

| Destination state \ event | setup starts | approved / folder check passes | denied, expired, check fails | token revoked or marker missing | Body restart |
| --- | --- | --- | --- | --- | --- |
| None | Drive: CodeShown; SMB or folder: Checking | - | - | - | None |
| CodeShown | new code | Ready | None | - | None |
| Checking | Checking | Ready | None | - | None |
| Ready | new setup; Ready stays until it succeeds | Ready | Ready | Unavailable | Ready |
| Unavailable | new setup | Ready | Unavailable | Unavailable | Unavailable |

A new destination leaves earlier items where they are; the index names each item's destination. "Use an existing archive" (after a reinstall) reads the manifests at the destination.

## Restoring

Settings lists moved items by class, Bot and month. Restoring fetches, verifies the digest, and calls the owner's `restore`.

| State \ event | restore asked | step succeeds | step fails | Body restart |
| --- | --- | --- | --- | --- |
| Idle | Fetching | - | - | Idle |
| Fetching | queued | Restoring | Idle: told why, archive untouched | Idle; ask again |
| Restoring | queued | Held | Idle: told why | Idle; ask again (idempotent) |
| Held (30 days) | already present | - | - | Held (stored in the index) |

A held item is not listed for removal for 30 days; then it follows the policy again. The mover and a restore never run together.

## Words shown in Settings

| Key | English | Japanese |
| --- | --- | --- |
| unchosen | Nothing is being deleted. Choose what happens to old data. | まだ何も消していません。古いデータの扱いを選んでください。 |
| delete | Data older than the period you set is deleted. It cannot be brought back. | 設定した期間より古いデータは消します。元に戻せません。 |
| move | Older data is copied to your storage, checked, then removed from this server. | 期間より古いデータは保存先へコピーし、確認してからこのサーバーから消します。 |
| chat | Older conversation history no longer appears on screen. | 古い会話の履歴は画面に表示されなくなります。 |
| transcripts | Old AI sessions cannot be resumed. Images and some background output are lost. | 古いAIの作業記録は再開できなくなります。画像と一部の裏の出力は失われます。 |
| workdirs | Work folders not used for a while are moved to your storage. A Bot brings one back when it needs it. | しばらく使っていない作業フォルダは保存先へ移します。必要になったらBotが戻します。 |
| projects | Downloaded libraries and build output in unused projects are removed. The next build takes longer. | 使っていないプロジェクトのライブラリと生成物を消します。次のビルドは時間がかかります。 |
| lattice | Details and history of old finished plans are no longer available. | 古い完了済みの計画の詳細と履歴は見られなくなります。 |
| unavailable | Your storage cannot be reached. Nothing is being deleted. Free space: {free}. | 保存先につながりません。何も消していません。空き容量: {free} |

## HTTP (Owner only)

| Route | Does |
| --- | --- |
| `GET /api/retention` | policy, destination state, last run, bytes per class |
| `POST /api/retention/preview` | what a given policy would remove |
| `PUT /api/retention/policy` | save; needs `confirm` when it removes without a copy |
| `POST /api/retention/destination` | set up SMB, folder or Drive; the password is write-only |
| `POST /api/retention/run`, `POST /api/retention/restore` | run now; restore one item |

## Implementation slices

| Slice | Owner | Contents | After |
| --- | --- | --- | --- |
| S0 | runtime (Molly) | measure `state/`, `rooms/` by owner and classify the unclassified 150G under `bots/`, read only | - |
| S1 | runtime (Molly) | policy, mover (delete mode), port, timer, preview, HTTP, notifications | audit |
| S2 | runtime (Molly), with distribution | rclone in image, SMB destination, mounted folder, verify, restore, move mode | S1 |
| S3 | conversation (N102) | `chat` port, paging change, room log rows | S1 |
| S4 | runtime (Molly); aiterm seat list (Elegg); `captured` 0.29.0 (Liveryn) | `transcripts` port; absorbs the unimplemented Antigravity and Codex design | S1 |
| S5 | runtime (Molly) | `projects` | S1 |
| S5b | runtime (Molly); `restore_work_folder` in integration (seat MCP) | `workdirs` port, moved note | S2 |
| S6a | Google Cloud OAuth client and consent screen (Cielo, with Owner actions); privacy policy (Polly); page on kitepon.dev (2B) | brand verification | Owner answers |
| S6 | runtime (Molly) | Drive: device flow, upload, verify | S2, S6a |
| S7 | auth-mediation (Rai) | `audit` port | S2 |
| S8 | Lattice (Ludmilla, Alice) | compaction of archived plans, then the port | S1 for the port |
| S9 | Web (Mika), gateway route (Admi), Apple (Rapi), Windows (Anis), Linux and Android (Neon) | Settings screen and restore list | S1; destination parts after S2, S6 |
| S10 | Trony | acceptance on real screens and production: default delete, NAS, Drive, destination unavailable | all |

## Implemented today

Phase 1 (Eternity CONDITIONAL_PASS, 2026-12-28): `writeHarnessConfig` prunes regular files older than 30 days (mtime) under the seat user's `.cache/gh` and `.cache/claude-cli-nodejs`. No state; symlinks never followed or removed; the caller waits at most 60s; a failure never fails startup. Excluded: `npm cache clean`, `uv cache prune`, `pnpm store prune`, installed browsers. It stays as it is and is not governed by the policy. The Claude auto-memory purge (`purgeBotsClaudeAutoMemory`) is unrelated.

## Open Owner questions

Trony is asking the Owner (2026-12-30):

1. Days per class, with the defaults above as the recommendation.
2. Drive needs Owner actions in Google Cloud: a project, the OAuth client, publishing and brand verification with a kitepon.dev page. Proceed?
