# Back up, restore, move and remove a BellTeam server

These steps are for a normal public install (`~/bellteam-server`, installed with `compose.yaml` and `install.sh`). Run them in a terminal on the server machine (on Windows, the WSL terminal) as the user who installed BellTeam.

## Memory and disk

For a small team (up to about five members):

| | Minimum | Comfortable |
|---|---|---|
| Memory available to Docker | 4 GB | 8 GB |
| Free disk | 20 GB | 40 GB or more |

These figures come from measurements plus a margin; a machine limited to exactly the minimum was not tested.

- The server with no member working used about 0.45 GB of memory.
- Each member with a running Claude Code process used about 0.1 to 0.2 GB (occasionally 0.4 GB), measured on a long-running installation. Other AIs were not measured.
- The built-in browser needs about 0.4 GB more for each light page it has open, and it is allowed up to 16 GB.
- The two server images take about 4.6 GB. An update keeps the previous version too. Each AI CLI you add takes roughly 0.4 GB or more, and conversations and work files grow with use.

## What a backup contains

- The install folder: `compose.yaml`, `install.sh`, your `.env` and override files, saved `.bellteam-compose.*` generations, and `runtime/` (members, their work folders, AI sign-ins stored in the shared home).
- Every Docker volume the BellTeam containers use: server state (settings, conversations, schedules), AI terminal state, installed AI CLIs, update records, and the built-in browser's logins.
- The version of the server image (by digest). The image itself is not stored; restoring downloads it again.

**A backup holds secrets** (AI sign-ins, access keys, browser logins, conversations). Keep it private.

Not in a backup: the Docker images, and whatever was only in the memory of a running AI (an answer being written when you stopped the server).

## 1. Back up

BellTeam stops while the copy is made and starts again at the end. Finish running work first.

<!-- step:backup -->
```sh
cd ~/bellteam-server
B="${B:-$HOME/bellteam-backup-$(date +%Y%m%d-%H%M)}"
mkdir -p "$B/volumes" && chmod 700 "$B"
cid=$(docker compose ps -q bellteam)
P=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$cid")
IMG=$(docker inspect -f '{{.Image}}' "$cid")
docker image inspect -f '{{index .RepoDigests 0}}' "$IMG" > "$B/image"
ids=$(docker ps -aq --filter "label=com.docker.compose.project=$P")
running=$(docker ps -q --filter "label=com.docker.compose.project=$P")
docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' $ids | sed '/^$/d' | sort -u > "$B/volume-names"
docker stop $running
pack() { docker run --rm --network none --user 0 -v "$1:/v:ro" -v "$B:/out" --entrypoint tar "$IMG" --numeric-owner --acls --xattrs -C /v -cf "/out/$2" .; }
for v in $(cat "$B/volume-names"); do
  docker volume inspect "$v" > "$B/volumes/$v.json"
  pack "$v" "volumes/$v.tar"
done
pack "$PWD" folder.tar
docker start $running
echo "Backup: $B"
```

Copy the whole backup folder to another disk. The files inside are owned by root.

## 2. Restore on the same machine, or move to another one

The target must have Docker and no BellTeam: on the same machine, remove the current one first (step 3, keeping the backup). The user's home folder path must be the same as on the old machine, because saved settings contain the full path of `~/bellteam-server`. Use a machine with the same CPU type.

Set `B` to the backup folder, then:

<!-- step:restore -->
```sh
REF=$(cat "$B/image")
docker pull "$REF"
mkdir -p ~/bellteam-server
unpack() { docker run --rm --network none --user 0 --mount "$1,target=/v" -v "$B:/in:ro" --entrypoint tar "$REF" --numeric-owner --acls --xattrs -C /v -xpf "/in/$2"; }
unpack "type=bind,source=$HOME/bellteam-server" folder.tar
for v in $(cat "$B/volume-names"); do
  args=$(docker run --rm -i --network none --entrypoint node "$REF" -e 'const v=JSON.parse(require("fs").readFileSync(0,"utf8"))[0];for(const [f,o] of [["--label",v.Labels],["--opt",v.Options]])for(const [k,x] of Object.entries(o||{}))console.log(f+"="+k+"="+x)' < "$B/volumes/$v.json")
  docker volume create $args "$v"
  unpack "type=volume,source=$v,volume-nocopy" "volumes/$v.tar"
  # Only needed for a backup made by a release before updates-20261230T080407Z (30 December 2026); harmless otherwise.
  docker run --rm --network none --user 0 --mount "type=volume,source=$v,target=/v,volume-nocopy" --entrypoint rm "$REF" -f /v/.prepared.json
done
cd ~/bellteam-server && BELLTEAM_SERVER_IMAGE="$REF" sh install.sh
```

This starts the version you backed up. Update afterwards from the app as usual. When moving, point the app at the new machine's address, and do not start the old server again: the two would act as the same team.

## 3. Remove BellTeam

This deletes all members, conversations and sign-ins on this machine. Back up first if you may want them.

<!-- step:remove -->
```sh
cd ~/bellteam-server
cid=$(docker compose ps -aq bellteam)
P=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$cid")
IMG=$(docker inspect -f '{{.Image}}' "$cid")
ids=$(docker ps -aq --filter "label=com.docker.compose.project=$P")
vols=$( { docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' $ids; docker volume ls -q --filter "label=com.docker.compose.project=$P"; } | sed '/^$/d' | sort -u)
docker rm -f $ids
docker volume rm $vols
docker network ls -q --filter "label=com.docker.compose.project=$P" | xargs -r docker network rm
cd ~ && docker run --rm --network none --user 0 -v "$HOME:/h" --entrypoint rm "$IMG" -rf /h/bellteam-server
```

The downloaded images stay. `docker image ls` shows them; delete those named `ghcr.io/kitepon/bellteam-*` with `docker image rm`.
