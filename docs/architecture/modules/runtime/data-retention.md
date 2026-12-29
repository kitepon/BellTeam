# Data retention and archive (design; phase 1 cache pruning implemented)

Owner module: runtime (Molly). Chart: `feat-data-retention-archive-20261230`. Replaces `home-retention.md`.
Status: everything except [Implemented today](#implemented-today) is a design awaiting Eternity's audit.

**The feature, and no more:** once a day, take what is past its period; delete it, or copy it to the chosen place, check the copy, delete it. Settings: delete / NAS / Google Drive, and the days.

**Rule for every condition:** one exists only if it names losing data the user chose to keep, deleting data in use, deleting data that is not BellTeam's, or writing to the wrong place.

## Function and data flow

```mermaid
flowchart LR
  S["Settings"] -->|Owner-only HTTP| P["state/retention/policy.json"]
  T["daily timer"] --> M["retention run"]
  P --> M
  M <-->|list / export / remove| O["data owners"]
  M -->|delete mode| X["removed"]
  M -->|move mode: copy, check| D["NAS or Google Drive, through rclone"]
  A["seat: restore_work_folder(name)"] --> R["restore"]
  D --> R --> W["bots/<id>/work/<name>"]
```

## Policy

```json
{ "version": 1, "mode": "delete | move", "destination": null,
  "days": { "chat": 90, "workdirs": 14, "transcripts": 30, "projects": 14, "lattice": 90 } }
```

- `delete` is the default on every install, new or existing; no file means the defaults. The release notes say so. Days: 7, 14, 30, 90, 180, 365 or never.
- A file that cannot be read: the run is skipped and reported; saving replaces it. The choice may have been `move`.
- `move` with a destination that is not usable (never signed in, unreachable, full, refused): nothing is deleted, the Owner is told once with the reason, the next day retries.
- The Owner's install is written as `move`, NAS, before the first release with the run is swapped in; nothing is deleted there until the NAS answers.

## The run

| State \ event | daily timer | step succeeds | destination error | item error | Body restart |
| --- | --- | --- | --- | --- | --- |
| Idle | Listing (unreadable policy or unusable destination: Idle, reported) | - | - | - | Idle |
| Listing | unchanged | next item (delete: Removing; move: Copying); none: Idle | Idle, reported | kind skipped | Idle |
| Copying | unchanged | Checking | Idle, reported; source kept | next item; source kept | Idle; next run copies again |
| Checking | unchanged | Removing | Idle, reported; source kept | next item; source kept | Idle |
| Removing | unchanged | next item | - | item kept, next item | Idle; repeating it is safe |

- Checking reads the copy back at the destination (size and sha256) in the same run, directly before Removing. A copy from an earlier run is never taken as proof.
- On a NAS, the marker file is read again for each item after Checking, directly before Removing: a destination that changed in between is a destination error.
- A waiting restore goes between two items; it does not wait for the run to end.
- A stored name carries the content's digest, so a copy is never overwritten (one chat day can be archived in parts).
- One item at a time. Folders are sent as a stream (`tar.zst` with the digest taken from the stream), so a full disk does not stop moving. Only a chat day uses a scratch file.
- The data's owner reads and removes its own files (bots' files as UID 1000); rclone and its config run as the server user (UID 1001), bytes through a pipe.

## Data owners

Each kind implements `list(before, mode)`, `export(item)` and `remove(item, digest)`; `remove` answers `changed` and removes nothing when the source differs from what was copied. Only the owner writes its data.

### chat (conversation, N102): first path

- Item: one Bot, one UTC day of machine-stream records past the period, with the matching room log rows.
- Kept: records of a pending request (in use) and each Bot's last record (the next `seq` continues from it).
- `remove` rewrites under `withMachineStreamWriteLock` with an atomic rename; `seq` is not renumbered; paging treats the first record in the file as the start.
- There is no restore into the screen; the files on the destination are readable.

### workdirs (runtime): first path

- Item: one folder `bots/<id>/work/<name>` with everything in it, unpushed and untracked files included. Move mode only; delete mode never touches it.
- Past the period: no file inside changed for it.
- In use, so kept: a process has its working directory, an open file or a command-line path inside; it is a linked git worktree or has linked worktrees; another repository borrows its objects (`objects/info/alternates`, at any depth); its path is in the Bot's `env.sh`, `setup.sh` or an active command schedule.
- Remove: rename to `work/.retention-removing-<name>`, repeat the in-use checks and compare path, size, mtime, mode and link target with what was sent, then delete; a difference renames it back. If `work/<name>` has been made again, the old folder stays as `work/<name>.retention-kept` and is reported. A restart repeats this step.
- The seat learns it from `work/<name>.moved.md` (when, where, size, unpushed branches, how to call it back); `docs/bot-environment.md` says the same once.
- `restore_work_folder(name)` (BellTeam MCP, own folders only): fetch, check the digest, unpack. It never overwrites an existing folder, touches the folder so the period starts again, and removes the note.

### Later kinds, each when ready

| Kind | Owner | Item and in-use rule |
| --- | --- | --- |
| `transcripts` (30) | runtime | one session or Antigravity family. Kept: used by a running, hibernated or vanished seat (aiterm list; an unreadable record removes nothing), or not started by BellTeam (recorded working folder outside the BellTeam root, or none). Antigravity: `agy conversations clean --yes <id>`, then `brain/<id>/.system_generated`; generated media stays. Codex: `codex delete --force <UUID>` (test on a scratch `CODEX_HOME` first). Claude: the folder `<session>/` belongs to the item; when BellTeam must keep sessions longer than Claude does (move mode, or days over 30) it sets `cleanupPeriodDays` and puts the previous value back afterwards. |
| `projects` (14) | runtime | deleted without a copy in both modes (rebuilt by tools): `node_modules`, `target`, `.venv`, `.next` beside their manifest, ignored and untracked, project unchanged, no process inside; `bots/<id>/.cache/{npm,pip,uv,go-build}` unchanged and no process inside. No other `.cache` folder. |
| `audit` | auth-mediation (Rai) | copy closed request day files before the module's own 90-day expiry; nothing else changes |
| `lattice` (90) | Lattice (Ludmilla, Alice) | finished archived plans, through the Store's offload port (Lattice `dfd-store-offload.md`, audited). `remove` with a digest answers `changed` when files differ: export again and drop the superseded copy (only the copy matching `removed.digest` restores; `gone` returns that digest). `in_git` true: a copy stays in the chart's Git history, so never say it is deleted. A restored plan counts as fresh from `restored_at`. History lists stay visible; only details and notes are away. Built after the compaction release and then the port are released; the kind stays unlisted until then |

`throughline.db` is not in scope: it is the memory that remains.

## Destinations

[rclone](https://rclone.org/) (MIT), pinned and sha256-checked in the image; read-back check with [`check --download`](https://rclone.org/commands/rclone_check/) or an equivalent streamed read. Its config `state/retention/rclone.conf` (0600, server user) holds the token or password; never logged, returned by HTTP or put on a command line.

- **NAS:** an SMB server, share, folder, user and password through rclone's [SMB backend](https://rclone.org/smb/); the password is obscured in the config (not encryption; the 0600 file protects it). The marker file `bellteam-archive.json` written at setup must be there, or the share is the wrong one. The copy there may be the only one, so each copy is read back before the source is removed.
  - The Owner's install (Vesti, 2026-12-30): `//192.168.1.3/bellteam-archive`, folder `body/`, account `bellteam-svc`; share and account do not exist yet, SMB3 encryption required (rclone against it is untested; S1 proves it). No snapshots and no off-site copy of that share. The container cannot reach TCP 445 today (main-server `DOCKER-USER`, SEC-022): it needs a narrow Owner-approved exception. The Owner types the password into Settings.
- **Google Drive:** the existing `bellteam-drive-cache` project (External, Production, `drive.file` only, branding set) plus a client of the type the [device flow](https://developers.google.com/identity/protocols/oauth2/limited-input-device) needs. The screen shows a code and a URL. BellTeam sees only files it created and never creates a share link. It never deletes a completed copy. Choosing delete or NAS instead revokes the token and removes it from the config; folders already moved there can be called back after signing in again. No encryption of BellTeam's own.

## Settings screen and HTTP (Owner only)

Choice: delete (default) / Google Drive / NAS; days per kind; sign-in; the last run and its reason when nothing happened.

| Route | Does |
| --- | --- |
| `GET /api/retention` | policy, destination state, last run |
| `PUT /api/retention/policy` | save |
| `POST /api/retention/destination` | start sign-in or NAS setup (password write-only) |

| Key | English | Japanese |
| --- | --- | --- |
| delete | Data older than the period is deleted. It cannot be brought back. | 期間より古いデータは消します。元に戻せません。 |
| move | Older data is copied to your storage, checked, then removed from this server. Downloaded libraries and build output are deleted without a copy. Anyone who can open the storage can read the files. The copy there may be the only one. | 期間より古いデータは保存先へコピーし、確認してからこのサーバーから消します。ダウンロードしたライブラリと生成物はコピーせずに消します。保存先を開ける人は中身を読めます。保存先のコピーが唯一の控えになることがあります。 |
| chat | Older conversation history no longer appears on screen. | 古い会話の履歴は画面に表示されなくなります。 |
| workdirs | Unused work folders are moved to your storage; a Bot brings one back when it needs it. | 使っていない作業フォルダは保存先へ移します。必要になったらBotが戻します。 |
| unavailable | Nothing is being deleted: {reason} | 何も消していません。理由: {reason} |

## Build order

**The run is switched on in the release where Settings on Web can choose delete, NAS or Google Drive, never earlier.** That release is also published no earlier than the effective date of the changed terms (the pages' go-live plus 14 days; a shorter notice is the Owner's decision), its notes state the 90-day chat default, that deleted data cannot be restored and where to change it, and Poli is told before any release deletes or moves another kind or changes a default or the choice of days. Chat history and idle work folders to the NAS are the first path to be built and tried; Google Drive is built for users who choose it.

| Slice | Owner | Contents | After |
| --- | --- | --- | --- |
| S1 | runtime (Molly) | policy, daily run, NAS (SMB) and marker through rclone (with distribution: rclone in the image), check, remove, HTTP, the one notification | - |
| S2 | runtime (Molly), `restore_work_folder` in the BellTeam MCP entrance (integration) | `workdirs`, moved note, restore | S1 |
| S3 | conversation (N102) | `chat` list, export, remove, paging change, room log rows | S1 (port) |
| S4 | Cielo, with Owner actions | device-flow client in the existing `bellteam-drive-cache` project; privacy text by Polly only if Google asks for it | - |
| S5 | runtime (Molly) | Google Drive destination and device-flow sign-in | S1, S4 |
| S6 | Web (Mika), gateway route (Admi) | Settings screen: choice, days, sign-in, last run | S1 |
| R | runtime (Molly) | the release that switches the run on | S1-S6 |

Later, each when ready and each on its own: `transcripts` (runtime; Elegg for the seat list), `projects` (runtime), `audit` (Rai), `lattice` (Ludmilla, Alice), Settings on the other apps (Rapi, Anis, Neon).

## Implemented today

Phase 1 (Eternity CONDITIONAL_PASS, 2026-12-28): `writeHarnessConfig` prunes regular files older than 30 days (mtime) under the seat user's `.cache/gh` and `.cache/claude-cli-nodejs`. No state; symlinks never followed or removed; the caller waits at most 60s; a failure never fails startup. Excluded: `npm cache clean`, `uv cache prune`, `pnpm store prune`, installed browsers. It stays as it is and is not governed by the policy. The Claude auto-memory purge (`purgeBotsClaudeAutoMemory`) is unrelated.
