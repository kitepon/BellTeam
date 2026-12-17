# BellTeam Ratchet rules (v1)

Source of truth for the shared rules. Advice rules are warn level: they show advice and the tool call still runs. A blocking rule names its protection and its recovery route.

## wait-ci-in-foreground
Do not poll CI or a release in the foreground. An external event is waited on with a connected schedule.

The same holds for a for, while or until loop that repeats an external lookup (npm view, gh, curl) with sleep: use a connected schedule for a release or CI, and stay in the existing CLI session for a script you started yourself. Ratchet v0.2.0 judges each simple command alone, so the BellTeam hook wrapper checks the whole loop (external lookup and sleep of 10 s or more in one loop) and the rule below checks the watcher forms; short or single lookups and sleeps stay allowed.

```rule
when: run
level: warn
pattern: ^watch\s.*\b(gh|curl)\b
say: Foreground polling of an external release or CI holds this seat: Hand it to start_process_wait (command="gh run watch <id> --exit-status", checkAfterMinutes, connect, todo retract if started); set_schedule only for multi-hour or multi-day restart-surviving checks and fixed wall-clock times.
ok: gh pr checks 123
ok: sleep 5 && npm test
ok: gh run list --limit 1
bad: watch -n 30 gh run list
```

## no-ci-watch-in-seat
Never run a blocking CI, PR or release watch (gh run watch, gh pr checks --watch) from a seat. Protection: a watch command holds the turn until the external run ends, so the seat cannot answer and its replies never reach BellTeam chat. Recovery: wait with start_process_wait (command="gh run watch <id> --exit-status", checkAfterMinutes, connect to the waiting task; todo retract if started) and end the turn; use set_schedule only for multi-hour or multi-day restart-surviving checks and fixed wall-clock times.

```rule
when: run
level: enforce
pattern: ^(?:(?:nohup|setsid|exec|time|timeout\s+\S+|env\s+\S+=\S+)\s+)*(?:(?:ba|z)?sh\s+-c\s+['"])?gh\s+(?:(?:-R|--repo)\s+\S+\s+)?(?:(?:run|workflow)\s+watch\b|(?:run|pr|release|workflow)\s+.*--watch(?:=(?:true|1))?(?:\s|$|['"]))
say: A blocking CI watch holds this seat until the run ends: hand it to start_process_wait (command="gh run watch <id> --exit-status", checkAfterMinutes, connect; todo retract if started) and end the turn.
fix: start_process_wait (command="gh run watch <id> --exit-status", checkAfterMinutes, connect the waiting task), then end the turn
ok: gh pr checks 123
ok: gh pr checks 123 --watch=false
ok: gh run list --limit 1
ok: gh run view 12345 --log-failed
ok: echo "do not run gh run watch"
ok: git commit -m "ban gh run watch"
ok: grep -n "gh run watch" docs/README.md
bad: gh run watch 12345
bad: gh run watch 12345 --exit-status
bad: gh pr checks 123 --watch
bad: gh pr checks --watch --interval 30
bad: gh -R kitepon/BellTeam run watch 1
bad: nohup gh run watch 12345
bad: gh workflow watch ci.yml
bad: bash -c 'gh run watch 1'
```

## no-sudo-git-in-user-repo
Run git as the repo owner. Use sudo only for the privileged deploy step.

```rule
when: run
level: warn
deny: sudo git *
say: Privileged git writes root-owned files into a user-owned repo: Run git as the repo owner (umask 022); sudo only for the deploy step.
ok: git status
bad: sudo git pull
```

## no-recursive-chown
Repair ownership of tracked sources and .git only. Never chown the whole tree.

```rule
when: run
level: warn
pattern: \bchown\s+(-[a-zA-Z]*R[a-zA-Z]*|--recursive)\b
say: Recursive chown can reach runtime and data mounts: Chown only tracked sources and .git.
ok: chown bell file.txt
bad: chown -R bell:bell /srv/bellteam
```

## no-os-package-install
Install tools under your project; never install OS packages from a seat.

```rule
when: run
level: warn
pattern: \bsudo\s+(apt|apt-get|dpkg)\s+.*\b(install|-i)\b
say: A seat does not install OS packages: Install under your project (/app/docs/bot-environment.md).
ok: apt list --installed
bad: sudo apt-get install -y jq
```

## no-abx-receive-in-seat
BellTeam delivers Approval Box answers to the seat by itself, so the standalone receiver is never started from a seat. Protection: a receiver run as a background or waiting command holds the turn (a 14 minute stall) and the seat's replies never reach BellTeam chat. Recovery: file the request with request_decision, tell the Owner with ask_owner or chat, and end the turn; the answer arrives as a new prompt.

```rule
when: run
level: enforce
pattern: ^(?:(?:nohup|setsid|exec|time|timeout\s+\S+|env\s+\S+=\S+)\s+)*(?:(?:node|nodejs|bun|deno)\s+(?:--(?:no-warnings|experimental-\S+)\s+)*)?\S*approval-box-receive\.mjs\b
say: BellTeam delivers Approval Box answers itself, and a started receiver stalls the seat: file request_decision, notify the Owner, and end the turn.
fix: request_decision, then end the turn; the answer arrives as a new prompt
ok: cat integrations/approval-box-receive.mjs
ok: node --check approval-box-receive.mjs
ok: grep -n receive approval-box-receive.mjs
bad: node approval-box-receive.mjs
bad: nohup node /srv/bellteam/shared/tools/approval-box/approval-box-receive.mjs --wait
bad: ./approval-box-receive.mjs
```
