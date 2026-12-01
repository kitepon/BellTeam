# BellTeam Ratchet rules (v1)

Source of truth for the shared rules. Every rule is warn level: it shows advice and the tool call still runs.

## wait-ci-in-foreground
Do not poll CI or a release in the foreground. An external event is waited on with a connected schedule.

```rule
when: run
level: warn
pattern: \bgh\s+(run|workflow)\s+watch\b|\bgh\s+(run|pr|release)\b.*\s--watch\b|^watch\s.*\b(gh|curl)\b
say: Foreground polling of an external release or CI holds this seat: Use set_schedule (connect a waiting task, or a repeating command schedule with notify=result); for a script you started, stay in its CLI session.
ok: gh pr checks 123
ok: sleep 5 && npm test
ok: gh run list --limit 1
bad: gh run watch 12345
bad: gh pr checks 123 --watch
bad: gh workflow watch ci.yml
bad: watch -n 30 gh run list
```

## poll-loop-in-foreground
A loop that repeats an external lookup with sleep is foreground polling. The evaluator hands such a loop to this rule as the marker command bellteam-poll-loop.

```rule
when: run
level: warn
deny: bellteam-poll-loop
say: A foreground loop polling an external release or CI holds this seat: use set_schedule (connect a waiting task, or a repeating command schedule with notify=result); for a script you started, stay in its CLI session.
ok: npm view left-pad version
ok: sleep 5 && npm test
bad: bellteam-poll-loop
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
