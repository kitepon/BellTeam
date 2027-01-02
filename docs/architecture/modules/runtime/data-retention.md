# Data retention and archive (design; phase 1 cache pruning implemented)

Owner module: runtime (Molly). Chart: `feat-data-retention-archive-20261230`. Replaces `home-retention.md`.
Status: audited (a1); the destination request format and the build order passed a2 with E1-E8, which are adopted here. Built: policy, daily run, ports and `GET` / `PUT policy` (S1, not switched on). The browser UI was retired on 2026-11-22, so the settings screens are in the native apps.

**The feature, and no more:** once a day, take what is past its period; delete it, or copy it to the chosen place, check the copy, delete it. Settings: delete / NAS / Google Drive, and the days.

**Rule for every condition:** one exists only if it names losing data the user chose to keep, deleting data in use, deleting data that is not BellTeam's, or writing to the wrong place.

## Function and data flow

Flows: dynamic view `runtime_retention_run`, `runtime_retention_codex`, `runtime_retention_lattice`, `runtime_retention_restore` in [module.c4](module.c4).

## Policy

```json
{ "version": 1, "mode": "delete | move", "destination": null,
  "days": { "chat": 90, "workdirs": 14, "transcripts": 30, "projects": 14, "lattice": 30, "throughline": 7 } }
```

- `delete` is the default on every install, new or existing; no file means the defaults. The release notes say so. Days: 7, 14, 30, 90, 180, 365 or never.
- A file that cannot be read: the run is skipped and reported; saving replaces it. The choice may have been `move`.
- `move` with a destination that is not usable (never signed in, unreachable, full, refused): nothing is deleted, the Owner is told once with the reason, the next day retries. The notice is a row from the first registered Bot to the Owner, prefixed `BellTeamからのお知らせ:`, sent in the scheduler conversation context (the Owner reads Bot conversations only; like any such row it pushes and appears in that Bot's rooms). With no Bot it is not marked told and the next run tries again.
- The Owner's install is written as `move`, NAS, before the first release with the run is swapped in; nothing is deleted there until the NAS answers.

## The run

Whether a run is in flight is [run.machine.json](../../../../src/retention/run.machine.json) (`diagrams show runtime-retention-run`). The steps inside a run are not saved, so a restart starts over.

| When | What happens |
| --- | --- |
| the run starts with an unreadable policy or an unusable destination | nothing is listed or removed, reported |
| a destination fails while listing, copying, checking or removing | the run ends, reported; the source is kept |
| a kind cannot be listed | that kind is skipped |
| one item fails | its source is kept, the next item goes on |
| the Body restarts | the next run lists and copies again; repeating a removal is safe |

- Checking reads the copy back at the destination (size and sha256) in the same run, directly before Removing. A copy from an earlier run is never taken as proof.
- On a NAS, the marker file is read again for each item after Checking, directly before Removing: a destination that changed in between is a destination error.
- A waiting restore goes between two items; it does not wait for the run to end.
- Body stop: no next item is started, nothing is removed after a copy, and no status or notice is written, so the next start runs again. Stop waits for the step in hand (at most 5 s).
- A stored name carries the content's digest, so a copy is never overwritten (one chat day can be archived in parts).
- One item at a time. Folders are sent as a stream (`tar.zst` with the digest taken from the stream), so a full disk does not stop moving. Only a chat day and a Lattice export use scratch space.
- The data's owner reads and removes its own files (bots' files as UID 1000); rclone and its config run as the server user (UID 1001), bytes through a pipe.

## Data owners

Each kind implements `list(before, mode)`, `export(item)` and `remove(item, digest)`, and optionally `prepare(policy)`, which every run calls before it asks the destination; `remove` answers `changed` and removes nothing when the source differs from what was copied. Only the owner writes its data.

### chat (conversation, N102): first path

- Item: one UTC day of every Bot's machine-stream records past the period, with the matching room log rows.
- Kept: records of a pending request (in use) and each Bot's last record (the next `seq` continues from it).
- `remove` rewrites under `withMachineStreamWriteLock` with an atomic rename; `seq` is not renumbered; paging treats the first record in the file as the start.
- There is no restore into the screen; the files on the destination are readable.

### workdirs (runtime): first path

- Item: one folder `bots/<id>/work/<name>` with everything in it, unpushed and untracked files included. Move mode only; delete mode never touches it.
- Past the period: no file inside changed for it.
- In use, so kept: a process has its working directory, an open file or a command-line path inside; it is a linked git worktree or has linked worktrees; another repository borrows its objects (`objects/info/alternates`, at any depth); its path is in the Bot's `env.sh`, `setup.sh` or an active command schedule.
- `work/clone-out` is a container; each folder in it is an item of its own, see [clone deliverables](#workdirs-clone-deliverables).
- Remove: rename to `work/.retention-removing-<name>`, repeat the in-use checks and compare path, size, mtime, mode and link target with what was sent, then delete; a difference renames it back. If `work/<name>` has been made again, the old folder stays as `work/<name>.retention-kept` and is reported. A restart repeats this step.
- The seat learns it from `work/<name>.moved.md` (when, where, size, unpushed branches, how to call it back); `docs/bot-environment.md` says the same once.
- `restore_work_folder(name)` (BellTeam MCP, own folders only): fetch, check the digest, unpack. It never overwrites an existing folder, touches the folder so the period starts again, and removes the note.

### Later kinds, each when ready

| Kind | Owner | Item and in-use rule |
| --- | --- | --- |
| `transcripts` (30) | runtime | one session, Codex family, Antigravity family, OpenCode family or [Grok family](#transcripts-grok-sessions). Kept: used by a running, hibernated or vanished seat (aiterm list; an unreadable record removes nothing), or not started by BellTeam (recorded working folder outside the BellTeam root, or none). Antigravity: `agy conversations clean --yes <id>`, then `brain/<id>/.system_generated`; generated media stays. Codex: one item is a whole family, see [Codex family](#codex-family). Claude: the folder `<session>/` belongs to the item; when BellTeam must keep sessions longer than Claude does (move mode, or days over 30) it sets `cleanupPeriodDays` and puts the previous value back afterwards. Built (`src/retention/transcripts.mjs`, `transcripts-seat.mjs`): the seat list is `pty_list` with `include: ['vanished']`, and a non-empty or missing `unreadable_sessions` removes nothing; the records are those under the shared HOME of this server; the period counts from the newest file of the item, judged again before removing; an Antigravity family is a conversation and its child conversations, its folder the parent's workspace; "keeping longer" is set as `cleanupPeriodDays: 36500` in `~/.claude/settings.json` by `prepare` (so also when the destination is down or the kind is `never`), the previous value recorded beside it, and a value someone else wrote meanwhile is left. A moved record has no restore tool; its `tar.zst` holds the paths relative to HOME. |
| `projects` (14) | runtime | deleted without a copy in both modes (rebuilt by tools): `node_modules`, `target`, `.venv`, `.next` beside their manifest, ignored and untracked, project unchanged, no process inside; `bots/<id>/.cache/{npm,pip,uv,go-build,nuget,puppeteer}` unchanged and no process inside. No other `.cache` folder. Built (`src/retention/projects.mjs`, `projects-seat.mjs`): looked for under the whole `bots/<id>/`, see [projects](#projects-the-whole-bot-project); the project is the enclosing git repository (outside one nothing is taken), unchanged by its file times with the rebuildable folders left out; manifests are `package.json`, `Cargo.toml` / `pom.xml`, `pyproject.toml` / `requirements.txt` / `setup.py` / `Pipfile`; everything is judged again directly before deleting. |
| `audit` | auth-mediation (Rai) | copy closed request day files before the module's own 90-day expiry; nothing else changes. Built (`src/retention/audit.mjs`, parent-only port of [auth-mediation](../auth-mediation/README.md)): `moveOnly`, no policy day, `list` ignores the period, `archived` is not counted as moved. It is the one exception to "nothing is deleted": if copying keeps failing, the 90-day expiry removes the file without a copy |
| `lattice` (30) | Lattice (module port), runtime (adapter) | finished archived plans; see [lattice](#lattice-archived-plans) |

### Codex family

Design 2026-12-31 (bug, chart `feat-retention-later-kinds-20261230` d3/i9), audit a4 CONDITIONAL_PASS adopted. Cause: `codex delete --force <id>` also deletes every descendant thread of `<id>`, while each rollout was listed as an item of its own, so removing a copied parent deleted children that were not copied (first run 2026-12-31: 1203 records lost).

Observed with codex-cli 0.177.3 on a scratch `CODEX_HOME`: the delete follows `thread_spawn_edges` of the state database through all levels, a member without a file included, and into `archived_sessions`. It did not follow a parent named only in an unindexed rollout, or `forked_from_id`. It fails on an id that has neither a file nor a thread row, and on a base whose history a fork still reads.

| Contract | Value |
| --- | --- |
| Item | id = the topmost thread; `ids` = every member, the ones without a file included; `paths` = every file Codex counts as a member's: `rollout-<time>-<thread>.jsonl`, `rollout-<time>-<thread>_<rollout>.jsonl` (a reverted thread) and either name with `.zst`. A file that cannot be read keeps the family |
| Relation | the union of `thread_spawn_edges`, `threads.attached_thread_parent_id` (no cascade observed), rollout `parent_thread_id` and `history_base.thread_id` (a fork and its base); a larger family only keeps more |
| Database | the files the CLI itself opens: `state_N.sqlite` and `thread_history_N.sqlite` with the highest N, in `sqlite_home` (`config.toml`, then `CODEX_SQLITE_HOME`), else `CODEX_HOME`. Absent: rollout metadata only. There and unreadable: no Codex item is listed or removed, reported |
| Database-only member | no file but rows in `thread_turns` / `thread_items`: move mode keeps the family (nothing copies them); delete mode counts its `threads.updated_at_ms` in the age |
| Judged on the family | held (any id), age (newest file of any member), recorded folder (every member with a file must be inside the root), readability (any member) |
| Before removing | the family is built again from both sources. Another set of members or files, a changed proof (move) or a member newer than the period (delete): `changed`, nothing removed |
| Removal | only members with a file, children before parents and a fork before its base, so no delete reaches a thread that was not just judged. A thread started under a member between the last read and its delete (seconds; no seat holds the family) is the remaining window |
| Partial failure | stop at the first failing member; the rest stay with their ancestors and are judged and copied again by the next run. A stored copy is never overwritten |
| Removal call | `thread/delete` on an app server of its own, `codex app-server --stdio`: only `initialize`, `initialized` and `thread/delete`, one member at a time in the order above. Never the shared daemon or its control socket: a server that has a thread open deletes it while open (`codex delete` goes through a running daemon) |
| Failure reason | Only a `result` for the request id is success. An error, 120 s without an answer or an exit without one stops the family; `CODEX_DELETE_FAILED` is logged with the item id, the member id and `error.message` (a thread another process has open answers `already has an active writer`) |

Nothing about a family's progress is saved: each run lists it again, copies it (move mode), checks the copy, reads the family again and removes it leaf first. A differing second read, a failed delete or a Body restart leaves the remaining members for the next run.

Test: the real CLI on a scratch `CODEX_HOME` (skipped where there is no codex CLI); a stub that removes one file cannot show the cascade. Cases: reverted thread, `.zst` child, database-only child with history rows, fork newer than its base, a thread held open by another process (refused, file kept, reason in the log).

The 62 `SEAT_PROCESS_FAILED` records of the first run (all still present): on a copy of their files and databases, `codex delete` succeeded for all 62. The cause of the run's failure is not established; a thread still open in another process (writer lock, which the copy does not carry) would fail this way, but nothing from the run confirms it.

### OpenCode family

The sessions are rows of `~/.local/share/opencode/opencode.db` (`session_v2`, `session_message`), read only. One item is a session with its children and forks; it is kept while any member is held, works outside the BellTeam root or is newer than the period. `move` copies the `opencode session export --standalone <id>` of each member (written under `~/.cache/bellteam-retention/opencode/` until the next run or the removal). Removal builds the family again, keeps it when anything changed, and runs `opencode session delete --standalone <id>`, deepest first, with `BELLTEAM_OPENCODE_HOOKS=off` and project config off; ids still in the database afterwards are a failure (`OPENCODE_DELETE_FAILED`). The database is never copied or removed as a file.

### lattice (archived plans)

Lattice 0.140.0 or later, its [offload port](https://github.com/kitepon/Lattice/blob/main/docs/architecture/dfd-store-offload.md) (`todo archive list / export / remove`). Built: the module port and the adapter; released by `r1-molly-release-lattice-kind`. The adapter is registered in `application-runtime.mjs`, so every Body release from `main` lists the kind. An item is one archived plan of one chart, `item_id = <project_id>#<plan_key>`. Only Lattice reads or writes the Store.

| Port `lattice-retention` (provider: lattice module) | Answer | Lattice call |
| --- | --- | --- |
| `charts()` | `{project_ids}` | `charts list` |
| `list({project_id, before})` | `{items: [{item_id, bytes, in_git}]}`; one chart per call | `todo archive list --before` |
| `export({item_id, to})` | `{digest}`; `to` is a new empty directory, a fresh one for every attempt | `todo archive export --plan --to` |
| `remove({item_id, digest, in_git})` (move) | `removed`, `gone` or `changed` | `todo archive remove --plan --digest` |
| `remove({item_id, before, in_git})` (delete) | the same | `todo archive remove --plan --delete --before` |

- The port calls Lattice through the module's `host()`. Seats are refused `todo archive export / remove / restore` (bare `todo archive` and `list` stay), from the first module release that carries 0.140.0.
- `remove` adds `--commit-store` when `in_git` is true, so a committed Store is not left dirty.
- Time limits: a plan can be gigabytes and the module's 60 s call limit does not fit. `export` is a read with its own long limit; `remove` has its own limit and a lane apart from the project's writes. The adapter clears a directory only after the call has ended. After an unknown `remove` result it asks once more; `gone` with the same digest (delete mode: state deleted) counts as done.
- A Lattice refusal reaches the adapter as its code and is an item error; nothing is removed. A chart that cannot be listed is added to `lastRun.failed` as `{kind, item: project_id, error}`.

| Adapter (owner port) | Rule |
| --- | --- |
| `export` | checks first that free space is at least `bytes` plus 1 GiB, otherwise the item fails and nothing is exported. Exports into `state/retention/lattice-export/<random>/`, streams it as `<plan_key>.tar.zst` packed reproducibly (`--sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner`; a non-zero tar exit destroys the stream) with the Lattice digest as `proof`, then removes the directory, also after a failure. Leftovers are removed at the start of every run |
| `remove`, move mode | only after the run's read-back check; the port's `digest` is the run's `proof`, not the archive hash. `changed` removes nothing and the next daily run exports again |
| `remove`, delete mode | the run passes its own `before` (a small change in `run.mjs`), which Lattice checks again under its lock. No export; cannot be undone |
| `gone` | not counted. Copies already sent stay; the one that restores is the one whose `export.json` digest equals the digest `gone` carries |

The run reads the policy again before each kind, so a `never` saved during a long run counts; a method or destination changed meanwhile ends the run and takes effect at the next one.

**What the Owner sees.** Titles, state, dates and connections stay in the history; details, notes, assignee, done condition and design memo go. A history card carries Lattice's `stored` mark as an optional key and apps show "moved to storage" or "deleted", not an empty memo. The seat answer to `todo show` says where the copy is instead of naming `todo archive restore`. The Apple, Windows, Linux and Android apps show this row (Trony 2026-12-30 08:59 JST: Apple store review does not hold the kind; the Linux period label "Charts" becomes "Finished plans"):

| Key | English | Japanese |
| --- | --- | --- |
| lattice | Details and notes of finished plans older than the period are removed; titles and dates stay. A copy in a chart's Git history remains. | 期間を過ぎた完了済みの工程は、詳細とメモを外します。題名と日付は残ります。工程表のGit履歴にある控えは残ります。 |

- No restore from BellTeam in this step: the files at the destination are readable, and the server user in the Body container can run `lattice todo archive restore` on them.
- Release notes name the kind, 30 days, that deletion is final and where to change it. Poli is told before the release.
- Release floor: before the release that lists the kind, the lattice module and the Body's built-in Lattice are 0.140.0 or later and Flora has confirmed that every seat runs it; after the first removal neither ever goes below 0.140.0.

`throughline.db` is not in scope: it is the memory that remains.

## Added 2027-01-02

Chart `feat-retention-10yr-20270102`. Owner rulings 2027-01-02: Throughline's detail records get a retention period with a 7-day default; all of it stays under `Settings > 古いデータ`. Existing defaults (chat 90, workdirs 14, transcripts 30, projects 14, lattice 30) do not change. Built (`src/retention/throughline.mjs`, `transcripts-seat.mjs`, `projects-seat.mjs`, `work-folders-seat.mjs`).

Measured on main-server 2027-01-02: Throughline `throughline.db` 16 GiB; Codex `thread_history_1.sqlite` 4.8 GiB with 90% free pages (`auto_vacuum=2`); `~/.grok/sessions` 369 MiB; rebuildable folders outside `work/` about 3.5 GiB.

### throughline (new kind, 7)

Owner of the data: Throughline. BellTeam only calls its CLI; it never opens or writes Throughline files.

| Item | Contract |
| --- | --- |
| Policy | `days.throughline`, default `7`, periods `7, 14, 30, 90, 180, 365, never`. A saved policy without it reads as 7, so it acts on every install from the first release that carries it. |
| Copy | none (`noCopy`), in `move` mode too. The deletion is final. |
| Call | `createThroughlineRunner({ root, seatCommands: true })` (UID 1000, the server's own binary; `THROUGHLINE_HOME` already passes `seat-exec`): `storage prune --days <N> --json`. |
| Reply | exit 0 with `schema: "throughline.storage_prune.v1"` counts as one removal. Anything else is a failed item (`RETENTION_THROUGHLINE_PRUNE_FAILED`, stderr logged) and the next daily run calls again. No other field of the reply is used. |
| Time limit | 2 hours (`AbortSignal`), for the first `VACUUM` of 16 GiB. It protects the later daily runs from one hung call; an interrupted `VACUUM` leaves the database as it was. |
| Order | last kind of the run, so the first long call delays no other kind. |
| Period handed over | `run.mjs` adds `days` to the arguments of `remove`; the owner has one item, `shared`. |

- What is deleted and kept is Throughline's contract (chart `throughline/storage-retention-compaction-20270102`). `storage prune` is in Throughline 0.32.0 and later; the image installs the newest `throughline` at or above 0.32.1 (0.32.0 ran a blocking full VACUUM) without a build cache, so a new Body carries it. A selected older Throughline fails the item and deletes nothing.
- As for every kind: a `move` destination that is not usable stops the whole run, this kind included.
- Rolling the Body back: an older Body refuses a saved policy with an unknown kind (`policy_unreadable`), so its run deletes nothing until the newer Body returns.

### transcripts: Grok sessions

- Record: `~/.grok/sessions/<encoded cwd>/<id>/`; the recorded folder is `info.cwd` of `summary.json`, the age the newest file.
- One item is a family: a session with every session named under its `subagents/`, through all levels (they are their own session folders). Kept when any member is held by a seat, any recorded folder is outside the BellTeam root, any member is newer than the period, or a member cannot be read. While a Grok seat has no reported `vendor_session_id`, no Grok session is listed.
- `move` copies the members' folders. Removal judges the family again, then runs `grok sessions delete <id>`, parents first. A folder still there afterwards is a failure (`GROK_DELETE_FAILED`).
- Measured with grok 1.0.122 on a scratch `GROK_HOME` (2027-01-02): deleting a parent leaves its subagents' folders, and deleting a subagent's session answers `Session '<id>' not found.` with exit 0 and removes nothing. Only a folder Grok disowns with that answer is removed by BellTeam itself (unofficial adapter). `session_search.sqlite` is not touched.
- `~/.grok/downloads` and `runtime` are programs, not records: not touched.

### transcripts: Codex history database compaction

Codex has no command for this, so this is an unofficial adapter, confined to `transcripts-seat.mjs`, as the seat user.

- Target: the `thread_history_N.sqlite` the CLI opens (same lookup as [Codex family](#codex-family)), only when `auto_vacuum` is 2 (incremental).
- Action: `PRAGMA incremental_vacuum(4096)` in steps (`busy_timeout` 1.5 s) until no free page is left, then a passive WAL checkpoint. No row and no schema changes; no full `VACUUM`.
- `SQLITE_BUSY` ends the attempt; the next run goes on. Any other error is reported for `transcripts` and does not stop the run.
- It runs in `prepare`, so also when the period is `never`: nothing is removed by it.

### projects: the whole Bot project

- Searched: all of `bots/<id>/`, not only `work/`. Never entered: `environment/`, `integrations/`, `docs/`, `assets/`, `.local/`, `.git`, `work/.clones` and any folder holding `.bellteam-clone` (seat-clones owns them).
- `integrations/` is left out as a whole: a tool that is not running now cannot be told from a retired one, and removing its `node_modules` stops the tool.
- The rest of the rule is unchanged (manifest beside it, ignored and untracked, unchanged for the period, no process inside, judged again before deleting). One addition: where the enclosing repository is the Bot project itself, the "project" that must be unchanged and idle is the folder holding the manifest, because the Bot's own records change every day; a manifest in the Bot project root itself keeps its folder.
- Caches under `bots/<id>/.cache/`: `npm`, `pip`, `uv`, `go-build`, `nuget`, `puppeteer`. A Puppeteer browser does not come back by itself: `npx puppeteer browsers install` (to be written in `docs/bot-environment.md`).

### workdirs: clone deliverables

`work/clone-out` holds one folder per finished clone (`work/clone-out/<cloneId>/`, [seat-clones](../seat-clones/README.md)): about 7.6 GiB on 2027-01-02. It is a container whose time moves with every new clone, so as one work folder it would never age.

- `work/clone-out` itself is never an item. Each `work/clone-out/<cloneId>/` directory is one, named `clone-out#<cloneId>` (item id, place at the destination, and the `name` for `restore_work_folder`; the note `work/clone-out/<cloneId>.moved.md` says that name).
- Kept while `work/.clones/<cloneId>` exists: that clone may still write there.
- Otherwise the `workdirs` rules as they are: move mode only, age by the newest file inside, the same in-use checks (path mentions use `work/clone-out/<cloneId>`), copy checked before removal.
- Done evidence cites paths under this folder: after the move the note beside the old place says how to call it back.

### Settings contract (agreed with Princess, 2027-01-02)

HTTP is unchanged: `days` gains the key `throughline`. The apps group the kinds by what the chosen mode does to the data:

| Chosen mode | Group (ja / en) | Kinds |
| --- | --- | --- |
| move | 保存先へ移すもの / Moved to your storage | `chat`, `workdirs`, `transcripts`, `lattice` |
| move | コピーせずに消すもの / Deleted without a copy | `projects`, `throughline` |
| delete | 消すもの / Deleted | `chat`, `transcripts`, `lattice`, `projects`, `throughline` |
| delete | 対象外（消しません） / Not deleted | `workdirs`, its picker disabled; the saved `days.workdirs` is still sent on save |

| Where | Japanese | English |
| --- | --- | --- |
| move mode, top note (replaces 「ダウンロードしたライブラリと生成物はコピーせずに消します。」) | 「コピーせずに消すもの」は保存先へ移さず削除します。 | Items under "Deleted without a copy" are deleted without copying to your storage. |
| `workdirs`, delete mode | 「消す」を選んでいる間は、作業フォルダには手を付けません。 | While "delete" is chosen, work folders are left alone. |
| `projects` label and note | ダウンロードしたライブラリと生成物 ／ また作れるので、控えは取りません。 | Downloaded libraries and build output / They can be made again, so no copy is kept. |
| `throughline` label | AIの作業記憶（Throughline） | AI working-session records (Throughline) |
| `throughline` note, red (danger) in both modes, contrast at least 4.5:1 on the card background (WCAG) | 退避せずに消します。期間を過ぎた古い作業セッションの記録（やり取りの本文・要約・道具の入出力・控え）をまとめて消します。進行中のセッション、BellTeamの会話画面の履歴、長期メモリ・ナレッジは残ります。 | Deleted without copying. Finished working-session records older than the period (conversation text, summaries, tool input/output, and raw transcript copies) are deleted together. Active sessions, BellTeam chat history, and long-term memories and knowledge stay. |

- The `throughline` note states what Throughline's audited prune deletes (whole finished sessions); if that changes, this text changes with it.
- Released apps: Apple shows only the kinds it knows and sends the rest back unchanged; Windows and Linux show a row labelled `throughline`. Neither loses the saved value.
- Release notes name the kind, 7 days, that deletion is final and where to change it. Poli is told before the release.

## Destinations

[rclone](https://rclone.org/) (MIT), pinned and sha256-checked in the image; read-back check with [`check --download`](https://rclone.org/commands/rclone_check/) or an equivalent streamed read. Its configs `state/retention/rclone.conf` (NAS password) and `drive.conf` (Drive token), 0600 and owned by the server user, are separate so that setting up one never rewrites the other; they are never logged, returned by HTTP or put on a command line.

- **NAS:** an SMB server, share, folder, user and password through rclone's [SMB backend](https://rclone.org/smb/); the password is obscured in the config (not encryption; the 0600 file protects it). The marker file `bellteam-archive.json` written at setup must be there, or the share is the wrong one. The copy there may be the only one, so each copy is read back before the source is removed.
  - The Owner's install (Vesti, 2026-12-30): `//192.168.1.3/bellteam-archive`, folder `body/`, account `bellteam-svc`; SMB3 encryption required. No snapshots and no off-site copy of that share. A mediated run (`n3b-sakura-nas-setup-run`) posts the password to the destination route. Share, account and the tcp/445 exception are live (`n1`, `n2`); an SMB login from the Body and rclone against required encryption are not tested yet.
- **Google Drive:** the existing `bellteam-drive-cache` project (External, Production, `drive.file` only, branding set) plus a client of the type the [device flow](https://developers.google.com/identity/protocols/oauth2/limited-input-device) needs. The screen shows a code and a URL. BellTeam sees only files it created and never creates a share link. It never deletes a completed copy. Choosing delete or NAS instead revokes the token and removes it from the config; folders already moved there can be called back after signing in again. No encryption of BellTeam's own. Copies go to the folder `BellTeam Archive`.
  - Client secret: Google's device flow treats an installed app as unable to keep one. It is not in git: the release build passes the repository secret `BELLTEAM_DRIVE_CLIENT_SECRET` as a BuildKit secret, and the image (public) holds it at `/usr/local/share/bellteam/google-drive-client-secret` (server user, 0400). A build without it offers no Drive; the release workflow fails when the file is empty.

## Settings screen and HTTP (Owner only)

Screens: Apple, Windows, Linux and Android apps. Choice: delete (default) / Google Drive / NAS; days per kind; destination setup; the last run and its reason when nothing happened. The gateway forwards these routes like other Owner routes; a seat gets 403.

| Route | Request | Reply |
| --- | --- | --- |
| `GET /api/retention` | - | `{policy, destinations:{nas, drive}, lastRun, waiting}`; `policy` is null when the file cannot be read |
| `PUT /api/retention/policy` | `{version:1, mode, destination:'nas'\|'drive'\|null, days}` | `{policy}`; 400 `RETENTION_POLICY_INVALID` (unknown kinds included) |
| `POST /api/retention/destination` (NAS) | `{kind:'nas', server, port?, share, folder, user, password}` | 200 `{destination}` after sign-in, marker write and read back; 400 `RETENTION_DESTINATION_INVALID`; 422 `{error:'RETENTION_DESTINATION_UNREACHABLE', reason}`, and the previous setting stays |
| `POST /api/retention/destination` (Drive) | `{kind:'drive'}` | 200 `{destination}` with `signIn`; a second call replaces the code; 422 as above when Google cannot be reached |

- A kind left out of `days` keeps its saved value. `days` in a reply holds only the kinds that act on this server; an app shows and sends only those.
- `policy: null`: the screen selects no choice, and saving needs one.
- `waiting` is always null: nothing waits for a choice. The field stays because released apps read it.
- `lastRun` is null or `{lastRunAt, blocked, removed, moved, failed:[{kind, item?, error}]}`. Screens show `lastRunAt`, the `blocked` text, the two counts and the number of failed items.
- A destination this server does not offer is absent from `destinations` (r1 has no `drive`).
- The NAS password is required in every NAS request, so a saved one is never sent to a changed server. A NAS setup answers within 60 seconds (422 `unreachable` past that); apps wait 90 seconds.
- The mediated run (`n3b`) calls `http://127.0.0.1:4180`, where a caller from the Body's own container is the Owner (`authMode` local, SEC-049). The route keeps the same Owner check as the other Owner routes. Under enforced login it needs a console-issued session instead.
- Drive: the token is revoked only when a saved policy changes from `drive` to something else. Starting sign-in again while signed in keeps the working token until the new sign-in succeeds.
- A `destinations` entry is `{ready, reason?}` plus, for NAS, `server, port, share, folder, user` (never the password), and, while a Drive sign-in waits, `signIn:{userCode, verificationUrl, expiresAt}`.
- `reason` (destinations and `lastRun.blocked`, also the chat notice) is one of the closed list below; anything else is `failed`.

| reason | English | Japanese |
| --- | --- | --- |
| not_configured | No storage is set up. | 保存先が設定されていません |
| unreachable | The storage cannot be reached. | 保存先につながりません |
| auth_failed | Sign-in to the storage failed. | 保存先のサインインに失敗しました |
| share_not_found | The shared folder was not found. | 共有フォルダが見つかりません |
| marker_missing | This is not the storage that was set up. | 設定した時の保存先と違います |
| sign_in_pending | Waiting for you to finish signing in. | サインインの完了を待っています |
| sign_in_denied | Sign-in was refused. | サインインが拒否されました |
| sign_in_expired | The sign-in code expired. | サインインの期限が切れました |
| destination_full | The storage is full. | 保存先の空きがありません |
| write_refused | The storage refused to save. | 保存先へ書き込めません |
| copy_mismatch | The copy did not match the original. | コピーの確認が合いませんでした |
| policy_unreadable | The retention settings cannot be read. | 保存期間の設定を読めません |
| failed | The storage reported an error. | 保存先でエラーが起きました |
- Drive progress is read with `GET /api/retention`. A Body restart drops a waiting code (`not_configured`); starting again gets a new one.
- Setting a destination does not select it: `PUT policy` chooses `mode` and `destination`.
- The request body with the password is never logged.

| Key | English | Japanese |
| --- | --- | --- |
| delete | Data older than the period is deleted. It cannot be brought back. | 期間より古いデータは消します。元に戻せません。 |
| move | Older data is copied to your storage, checked, then removed from this server. Downloaded libraries and build output are deleted without a copy. Anyone who can open the storage can read the files. The copy there may be the only one. The authentication audit records (callers, item names, folders, API paths; no secret values) are copied there too. | 期間より古いデータは保存先へコピーし、確認してからこのサーバーから消します。ダウンロードしたライブラリと生成物はコピーせずに消します。保存先を開ける人は中身を読めます。保存先のコピーが唯一の控えになることがあります。認証の監査記録（呼び出し元、項目名、フォルダ、APIのパス。秘密の値は含みません）も保存先へコピーします。 |
| chat | Older conversation history no longer appears on screen. | 古い会話の履歴は画面に表示されなくなります。 |
| workdirs | Unused work folders are moved to your storage; a Bot brings one back when it needs it. | 使っていない作業フォルダは保存先へ移します。必要になったらBotが戻します。 |
| unavailable | Nothing is being deleted: {reason} Authentication audit records still expire after 90 days. | 何も消していません。理由: {reason}。ただし認証の監査記録は90日で消えます。 |

## Build order

Three releases, each published by Molly. Chart ids in `feat-data-retention-archive-20261230`.

| Release | Contents | Acts where |
| --- | --- | --- |
| `r1-molly-release-nas` | `s1` policy and run (built), `s2` work folders and restore, `s3` chat port (N102, built), `s5` NAS through rclone (rclone in the image) | only an install where a policy file was saved (an explicit choice, such as the Owner's NAS) |
| `r2-molly-release-drive` | `s4` Google Drive and device-flow sign-in (client: `g1`) | same |
| `r3-molly-default-on` | the run acts on every install; no policy file means the default, delete | every install; the changed terms are live (effective 2026-12-30, Approval Box K-XY44E3). It does not wait for the Apple store review (Owner 2026-12-30: only promotion may follow the end of a review); the iPhone, iPad and Mac apps get the setting from 1.0.16 |

The notes of the release that turns deletion by default on state the 90-day chat default, that deleted data cannot be restored and where to change it. Poli is told before any release deletes or moves another kind or changes a default or the choice of days.

Later, each when ready and each on its own: `transcripts` (runtime; Elegg for the seat list), `projects` (runtime), `audit` (Rai), `lattice` (port: Flora; adapter and release: Molly; see [lattice](#lattice-archived-plans)).

## Implemented today

Phase 1 (Eternity CONDITIONAL_PASS, 2026-12-28): `writeHarnessConfig` prunes regular files older than 30 days (mtime) under the seat user's `.cache/gh` and `.cache/claude-cli-nodejs`. No state; symlinks never followed or removed; the caller waits at most 60s; a failure never fails startup. Excluded: `npm cache clean`, `uv cache prune`, `pnpm store prune`, installed browsers. It stays as it is and is not governed by the policy. The Claude auto-memory purge (`purgeBotsClaudeAutoMemory`) is unrelated.
