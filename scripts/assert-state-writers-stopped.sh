#!/bin/sh
# Run after compose stop, before touching data/HOME/Cursor. No Docker socket
# is mounted into the reader, and only container state/restart policy/mounts are inspected.
set -eu
case "$#:${1-}" in
  0:) maintenance=false;;
  1:--maintenance) maintenance=true;;
  *) echo SERVER_STATE_WRITER_ARGUMENTS_INVALID >&2; exit 1;;
esac
stopped_container=${BELLTEAM_STOPPED_CONTAINER_ID:-}
resume_source=${BELLTEAM_RESUME_SOURCE_VOLUME:-}
case "$resume_source" in *[!a-zA-Z0-9_.-]*) echo SERVER_STATE_WRITER_METADATA_INVALID >&2; exit 1;; esac
case "$stopped_container" in *[!a-f0-9]*) echo SERVER_STATE_CONTAINER_ID_INVALID >&2; exit 1;; esac
[ -z "$stopped_container" ] || [ "${#stopped_container}" -eq 64 ] || { echo SERVER_STATE_CONTAINER_ID_INVALID >&2; exit 1; }
# config --images also includes dependency images; select the server from canonical YAML.
image=$(docker compose config --format yaml | awk '
  /^services:$/ { services=1; next }
  services && /^[^ ]/ { services=0 }
  services && /^  bellteam:$/ { server=1; next }
  server && /^  [^ ]/ { server=0 }
  server && /^    image: / { value=substr($0,12); gsub(/^["\047]|["\047]$/, "", value); print value; exit }
')
case "$image" in ''|*[[:space:]]*) echo SERVER_STATE_IMAGE_INVALID >&2; exit 1;; esac
image=$(docker image inspect --format '{{.Id}}' "$image")
digest=${image#sha256:}
case "$digest" in *[!a-f0-9]*|'') echo SERVER_STATE_IMAGE_INVALID >&2; exit 1;; esac
[ "$image" = "sha256:$digest" ] && [ "${#digest}" -eq 64 ] || { echo SERVER_STATE_IMAGE_INVALID >&2; exit 1; }
if "$maintenance" && [ -n "${BELLTEAM_SERVER_IMAGE:-}" ]; then
  expected=$(docker image inspect --format '{{.Id}}' "$BELLTEAM_SERVER_IMAGE")
  [ "$image" = "$expected" ] || { echo SERVER_STATE_IMAGE_CHANGED >&2; exit 1; }
fi
command -v realpath >/dev/null || { echo SERVER_STATE_REALPATH_REQUIRED >&2; exit 1; }
staging=$(mktemp -d "${TMPDIR:-/tmp}/bellteam-writers.XXXXXX")
trap 'rm -rf "$staging"' 0
trap 'exit 1' 1 2 15
printf '%s\n' "$stopped_container" > "$staging/stopped-container.txt"
printf '%s\n' "$resume_source" > "$staging/resume-source-volume.txt"
printf '%s\n' "${BELLTEAM_PREFLIGHT_EXEMPT:-}" > "$staging/exempt.txt"
config=$(docker compose config --format json)
if "$maintenance"; then
  # Normalize first so .env-selected files, project and relative paths survive.
  maintenance_compose="$(CDPATH= cd "$(dirname "$0")/.." && pwd)/compose.state-maintenance.json"
  config=$(printf '%s' "$config" | docker compose --project-directory "$PWD" -f - -f "$maintenance_compose" config --format json --no-path-resolution)
fi
printf '%s' "$config" | docker run --pull never --rm -i --network none --read-only \
  --entrypoint /usr/local/bin/node "$image" /app/src/server-state-writers.mjs plan > "$staging/plan.json"
unset config
ids=$(docker ps -aq --no-trunc)
: > "$staging/containers.jsonl"
if [ -n "$ids" ]; then
  # Docker emits hexadecimal IDs, never arbitrary shell input.
  set -- $ids
  for id do case "$id" in *[!a-f0-9]*|'') echo SERVER_STATE_CONTAINER_ID_INVALID >&2; exit 1;; esac; done
  inspect_format='{"id":{{json .Id}},"name":{{json .Name}},"running":{{json .State.Running}},"restarting":{{json .State.Restarting}},"restartPolicy":{{json .HostConfig.RestartPolicy.Name}},"mounts":{{json .Mounts}},"configMounts":{{json (index .HostConfig "Mounts")}}}'
  if ! docker inspect --format "$inspect_format" "$@" > "$staging/containers.jsonl"; then
    # A short-lived container may exit between the listing and inspect; one that no longer exists cannot write.
    : > "$staging/containers.jsonl"
    for id do
      if docker inspect --format "$inspect_format" "$id" > "$staging/one.json"; then cat "$staging/one.json" >> "$staging/containers.jsonl"
      else
        remaining=$(docker ps -aq --no-trunc)
        case " $(echo $remaining) " in *" $id "*) echo SERVER_STATE_WRITER_METADATA_INVALID >&2; echo "writer-check-detail=container=$id" >&2; exit 1;; esac
      fi
    done
  fi
fi
reader() {
  docker run --pull never --rm --network none --read-only --user 0:0 \
    --mount "type=bind,source=$staging,target=/check,readonly" \
    --entrypoint /usr/local/bin/node "$image" /app/src/server-state-writers.mjs "$1"
}
reader volumes > "$staging/volume-names.txt"
: > "$staging/volumes.jsonl"
while IFS= read -r volume; do
  [ -n "$volume" ] || continue
  case "$volume" in *[!a-zA-Z0-9_.-]*) echo SERVER_STATE_VOLUME_INVALID >&2; exit 1;; esac
  # Read backing metadata, not arbitrary driver option values. Unsupported
  # drivers/options remain unknown; credentials in remote-driver options are
  # never copied to the evidence directory.
  if ! docker volume inspect --format '{"name":{{json .Name}},"driver":{{json .Driver}},"mountpoint":{{json .Mountpoint}},"optionCount":{{len .Options}},"type":{{if and (eq .Driver "local") (eq (index .Options "type") "none")}}{{json (index .Options "type")}}{{else}}null{{end}},"device":{{if and (eq .Driver "local") (eq (index .Options "type") "none") (or (eq (index .Options "o") "bind") (eq (index .Options "o") "bind,rw") (eq (index .Options "o") "rw,bind") (eq (index .Options "o") "rbind"))}}{{json (index .Options "device")}}{{else}}null{{end}},"options":{{if and (eq .Driver "local") (eq (index .Options "type") "none") (or (eq (index .Options "o") "bind") (eq (index .Options "o") "bind,rw") (eq (index .Options "o") "rw,bind") (eq (index .Options "o") "rbind"))}}{{json (index .Options "o")}}{{else}}null{{end}}}' \
    "$volume" >> "$staging/volumes.jsonl"; then
    # Dropped only when the volume and its container are both gone; a volume named by the plan stays required by the reader.
    listed=$(docker volume ls --format '{{.Name}}')
    case " $(echo $listed) " in *" $volume "*) echo SERVER_STATE_WRITER_METADATA_INVALID >&2; echo "writer-check-detail=volume=$volume" >&2; exit 1;; esac
    remaining=$(docker ps -aq --no-trunc)
    : > "$staging/remaining.jsonl"
    while IFS= read -r line; do
      id=${line#'{"id":"'}; id=${id%%'"'*}
      case " $(echo $remaining) " in *" $id "*) printf '%s\n' "$line" >> "$staging/remaining.jsonl";; esac
    done < "$staging/containers.jsonl"
    cp "$staging/remaining.jsonl" "$staging/containers.jsonl"
  fi
done < "$staging/volume-names.txt"
reader sources > "$staging/sources.txt"
# Protected mounts need the daemon's filesystem credentials, not a Host chmod.
daemon_paths=false
[ "${BELLTEAM_CONTAINER_UPDATE_WORKER:-}" != 1 ] || daemon_paths=true
while IFS= read -r kind && IFS= read -r source; do
  if [ "$kind" = observed ] && [ ! -e "$source" ]; then daemon_paths=true; fi
done < "$staging/sources.txt"
if "$daemon_paths"; then
  docker run --pull never --rm --network none --read-only --user 0:0 \
    --cap-drop ALL --cap-add DAC_READ_SEARCH --security-opt no-new-privileges \
    --mount "type=bind,source=$staging,target=/check,readonly" \
    --mount type=bind,source=/,target=/host,readonly \
    --entrypoint /usr/local/bin/node "$image" /app/src/server-state-writers.mjs canonical > "$staging/canonical.txt"
else
: > "$staging/canonical.txt"
while IFS= read -r kind && IFS= read -r source; do
  case "$kind" in
    observed|planned) ;;
    volume)
      # Native volume paths belong to the Docker VM, not the host filesystem.
      printf '%s\n%s\n' "$source" "$source" >> "$staging/canonical.txt"
      continue;;
    *) echo SERVER_STATE_PATH_INVALID >&2; exit 1;;
  esac
  current=$source
  suffix=
  # Fresh installs may not have the final directories yet. Resolve every
  # existing ancestor; a dangling symlink is not an absent fresh directory.
  while [ ! -e "$current" ]; do
    [ ! -L "$current" ] || { echo SERVER_STATE_PATH_INVALID >&2; exit 1; }
    parent=$(dirname "$current")
    [ "$parent" != "$current" ] || { echo SERVER_STATE_PATH_INVALID >&2; exit 1; }
    suffix="/$(basename "$current")$suffix"
    current=$parent
  done
  resolved=$(realpath "$current")
  if [ "$resolved" = / ] && [ -z "$suffix" ]; then canonical=/
  else canonical="${resolved%/}$suffix"; fi
  printf '%s\n%s\n' "$source" "$canonical" >> "$staging/canonical.txt"
done < "$staging/sources.txt"
fi
reader verify
