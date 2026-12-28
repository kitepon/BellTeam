#!/bin/sh
set -eu
cd "${BELLTEAM_INSTALL_DIR:-$(dirname "$0")}"
# Names the administrators of the authentication module of this installation. Written while BellTeam runs; read at its next request.
if [ "${1-}" = auth-owner ]; then
  shift
  cid=$(docker compose ps -q bellteam)
  [ -n "$cid" ] || { echo 'BellTeamを起動してから実行してください。' >&2; exit 1; }
  image=$(docker inspect --format '{{.Image}}' "$cid")
  mount=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/run/bellteam-maintenance"}}{{if .Name}}type=volume,source={{.Name}}{{else}}type=bind,source={{.Source}}{{end}}{{end}}{{end}}' "$cid")
  [ -n "$mount" ] || { echo AUTH_OWNER_STATE_UNAVAILABLE >&2; exit 1; }
  docker run --pull never --rm --network none --read-only --user 0:0 --mount "$mount,target=/m" \
    --entrypoint /usr/local/bin/node "$image" -e '
const fs=require("node:fs"),args=process.argv.slice(1),admins=[],file="/m/auth-mediation-owner.json";
const usage=()=>{console.error("使い方: sh install.sh auth-owner --admin <Bot ID> [--admin <Bot ID>] --vault <名前> | --clear");process.exit(2)};
if(args.join()==="--clear"){fs.rmSync(file,{force:true});console.log("auth-owner: 削除しました")}else{
let vault;
for(let i=0;i<args.length;i+=2){if(args[i]==="--admin")admins.push(args[i+1]);else if(args[i]==="--vault"&&vault===undefined)vault=args[i+1];else usage()}
const ids=[...new Set(admins)];
if(!ids.length||ids.length>8||!ids.every(v=>/^[a-z0-9][a-z0-9-]{0,63}$/.test(v||""))||!vault||vault.length>128||vault!==vault.trim()||vault.startsWith("-")||/[\x00-\x1f\x7f]/.test(vault))usage();
fs.writeFileSync(file+".tmp",JSON.stringify({admins:ids,vault})+"\n");fs.chownSync(file+".tmp",0,1001);fs.chmodSync(file+".tmp",0o640);fs.renameSync(file+".tmp",file);
console.log("auth-owner: 管理者 "+ids.join(", ")+" / 保管庫 "+vault)}
' -- "$@"
  exit 0
fi
if [ "${1-}" = --install-web-gateway ] || [ "${1-}" = --install-notifications ] || [ "${1-}" = --install-members ] || [ "${1-}" = --install-memory ] || [ "${1-}" = --install-usage ] || [ "${1-}" = --install-diagnostics ] || [ "${1-}" = --install-conversation ]; then
  component=web-gateway
  [ "$1" != --install-notifications ] || component=notifications
  [ "$1" != --install-members ] || component=members
  [ "$1" != --install-memory ] || component=memory
  [ "$1" != --install-usage ] || component=usage
  [ "$1" != --install-diagnostics ] || component=diagnostics
  [ "$1" != --install-conversation ] || component=conversation
  shift
  [ "$#" -eq 4 ] || { echo GATEWAY_INSTALL_ARGUMENTS >&2; exit 2; }
  saved=$(CDPATH= cd "$1" && pwd)
  [ "$(dirname "$saved")" = "$PWD" ] && [ -f "$saved/normal.json" ] || { echo GATEWAY_INSTALL_SAVED_MODEL >&2; exit 1; }
  case "$(basename "$saved")" in .bellteam-compose.*) ;; *) echo GATEWAY_INSTALL_SAVED_MODEL >&2; exit 1;; esac
  version=$2; source=$3; signer=$4
  case "$version$source$signer" in *[!a-f0-9]*) echo GATEWAY_INSTALL_ARGUMENTS >&2; exit 2;; esac
  [ "${#version}" -eq 64 ] && [ "${#source}" -eq 40 ] && [ "${#signer}" -eq 40 ] || { echo GATEWAY_INSTALL_ARGUMENTS >&2; exit 2; }
  umask 077
  staging=$(mktemp -d "${TMPDIR:-/tmp}/bellteam-gateway-install.XXXXXX")
  trap 'rm -rf "$staging"' 0
  trap 'exit 1' 1 2 15
  cid=$(docker compose --project-directory "$PWD" -f "$saved/normal.json" ps --all --quiet --no-trunc bellteam)
  case "$cid" in *[!a-f0-9]*) echo GATEWAY_INSTALL_CONTAINER >&2; exit 1;; esac
  [ "${#cid}" -eq 64 ] || { echo GATEWAY_INSTALL_CONTAINER >&2; exit 1; }
  # No Config.Env or credentials enter the model or command output.
  docker container inspect --format '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"restarting":{{json .State.Restarting}},"readOnly":{{json .HostConfig.ReadonlyRootfs}},"mounts":{{json .Mounts}},"specMounts":{{json .HostConfig.Mounts}},"project":{{json (index .Config.Labels "com.docker.compose.project")}}}' "$cid" > "$staging/current.json"
  image=$(docker container inspect --format '{{.Image}}' "$cid")
  case "$image" in sha256:*) ;; *) echo GATEWAY_INSTALL_IMAGE >&2; exit 1;; esac
  image_digest=${image#sha256:}
  case "$image_digest" in *[!a-f0-9]*) echo GATEWAY_INSTALL_IMAGE >&2; exit 1;; esac
  [ "${#image_digest}" -eq 64 ] || { echo GATEWAY_INSTALL_IMAGE >&2; exit 1; }
  docker compose --project-directory "$PWD" -f "$saved/normal.json" config --format json > "$staging/normal.json"
  {
    printf '['; cat "$staging/normal.json"; printf ','; cat "$staging/current.json"; printf ']'
  } | docker run --pull never --rm -i --network none --read-only --entrypoint /usr/local/bin/node "$image" "/app/src/$component-install-plan.mjs" > "$staging/helper.json"
  docker compose --project-directory "$PWD" -f "$staging/helper.json" run --pull never --rm --no-deps -T "$component-install" "$version" "$source" "$signer"
  exit 0
fi
pull=true
recovery=false
saved=
case "$#:${1-}" in
  0:) ;;
  1:--no-pull) pull=false ;;
  2:--recover) recovery=true; pull=false; saved=$(CDPATH= cd "$2" && pwd) ;;
  *) echo '使い方: sh install.sh [--no-pull] | --recover <保存世代> | --install-conversation <保存世代> <archiveSHA> <sourceSHA> <signerSHA> | --install-memory <保存世代> <archiveSHA> <sourceSHA> <signerSHA> | --install-members <保存世代> <archiveSHA> <sourceSHA> <signerSHA> | --install-notifications <保存世代> <archiveSHA> <sourceSHA> <signerSHA> | --install-web-gateway <保存世代> <archiveSHA> <sourceSHA> <signerSHA>' >&2; exit 2 ;;
esac
umask 077
staging=$(mktemp -d "${TMPDIR:-/tmp}/bellteam-install.XXXXXX")
keep_saved=false
probe=
resume_volume=
resume_source=
resume_count=0
resume_receiver_pid=
resume_producer_pid=
resume_receipt_pid=
cleanup() {
  install_result=$?
  trap - 0
  for child in "$resume_producer_pid" "$resume_receiver_pid" "$resume_receipt_pid";do
    [ -z "$child" ] || { kill "$child" 2>/dev/null || :;wait "$child" 2>/dev/null || :; }
  done
  if [ -n "$probe" ]; then
    docker run --pull never --rm --network none --read-only --user 0:0 \
      --mount "type=bind,source=$probe,target=/probe" --entrypoint /usr/local/bin/node "$image" \
      -e 'require("fs").rmSync("/probe/closed",{recursive:true,force:true})' >/dev/null 2>&1 || :
    rmdir "$probe" 2>/dev/null || :
  fi
  rm -rf "$staging" || { [ "$install_result" -ne 0 ] || install_result=1; }
  if [ -n "$saved" ] && ! "$keep_saved"; then
    rm -rf "$saved" || { [ "$install_result" -ne 0 ] || install_result=1; }
  fi
  exit "$install_result"
}
trap cleanup 0
trap 'exit 1' 1 2 15
if "$recovery"; then
  # Recovery never synthesizes an old model from the current template.
  keep_saved=true
  [ "$(dirname "$saved")" = "$PWD" ] && [ -f "$saved/previous-normal.json" ] || {
    echo SERVER_STATE_PREVIOUS_MODEL_UNVERIFIED >&2; exit 1;
  }
  COMPOSE_FILE="$saved/normal.json"
  export COMPOSE_FILE
fi
# The built-in browser never decides the result of an installation: its image and its start may fail alone.
services=$(docker compose config --services)
core=$(printf '%s\n' "$services" | grep -vx bellteam-browser)
browser=$(printf '%s\n' "$services" | grep -x bellteam-browser || :)
if "$pull"; then docker compose pull $core; fi
if [ -n "$browser" ] && ! "$recovery"; then
  policy=missing
  if "$pull"; then policy=always; fi
  docker compose pull --policy "$policy" bellteam-browser || echo '内蔵ブラウザのイメージを取得できませんでした。本体の設置は続けます。' >&2
fi
# The worker's 1800 s installer budget must still cover the 30 s stop grace, 120 s sidecar wait and 300 s body start after the drain.
quiesce_limit=$(( $(date +%s) + 1800 - 450 ))
docker compose config --format json > "$staging/normal.raw.json"
# config --images also includes dependency images; select the server from canonical YAML.
image=$(docker compose -f "$staging/normal.raw.json" config --format yaml | awk '
  /^services:$/ { services=1; next }
  services && /^[^ ]/ { services=0 }
  services && /^  bellteam:$/ { server=1; next }
  server && /^  [^ ]/ { server=0 }
  server && /^    image: / { value=substr($0,12); gsub(/^["\047]|["\047]$/, "", value); print value; exit }
')
case "$image" in ''|*[[:space:]]*) echo SERVER_STATE_IMAGE_INVALID >&2; exit 1;; esac
selected_image=$image
if ! "$pull" && ! docker image inspect "$image" >/dev/null; then
  echo '指定したローカルイメージがありません。先にビルドしてください。起動中のBellTeamは変更していません。' >&2
  exit 1
fi
image=$(docker image inspect --format '{{.Id}}' "$image")
case "$image" in sha256:*) ;; *) echo SERVER_STATE_IMAGE_INVALID >&2; exit 1;; esac
BELLTEAM_SERVER_IMAGE=$image
export BELLTEAM_SERVER_IMAGE
docker version --format '{{.Server.APIVersion}}' | docker run --pull never --rm -i --network none --read-only \
  --entrypoint /usr/local/bin/node "$image" -e '
const v=require("fs").readFileSync(0,"utf8").trim().match(/^(\d+)\.(\d+)$/);
if(!v||Number(v[1])<1||Number(v[1])===1&&Number(v[2])<45){console.error("SERVER_STATE_ENGINE_API_UNSUPPORTED");process.exit(1)}'
mkdir "$staging/scripts"
for path in compose.cursor-update.yaml compose.state-maintenance.json scripts/update-cursor.sh scripts/assert-state-writers-stopped.sh; do
  docker run --pull never --rm --network none --read-only --entrypoint /bin/cat "$image" "/app/$path" > "$staging/$path"
done
if ! "$recovery"; then
  saved=$(mktemp -d "$PWD/.bellteam-compose.XXXXXX")
  : > "$saved/state-untouched"
  docker compose --project-directory "$PWD" -f "$staging/compose.state-maintenance.json" \
    config --format json > "$staging/maintenance.raw.json"
  {
    printf '['; cat "$staging/normal.raw.json"; printf ','; cat "$staging/maintenance.raw.json"; printf ']'
  } | docker run --pull never --rm -i --network none --read-only --entrypoint /usr/local/bin/node "$image" -e '
const fs=require("node:fs"),path=require("node:path");
try {
  const [normal,maintenance]=JSON.parse(fs.readFileSync(0,"utf8").replaceAll("$$","$"));
  const [image,saved,selected]=process.argv.slice(1),service=normal.services.bellteam;
  if(typeof normal.name!=="string"||!path.isAbsolute(saved))throw Error();
  const bind=target=>{const m=service.volumes.filter(v=>v.target===target);if(m.length!==1||m[0].type!=="bind"||m[0].read_only||typeof m[0].source!=="string"||/[\0\r\n]/.test(m[0].source))throw Error();return path.resolve(m[0].source)};
  const data=bind("/srv/bellteam"),home=bind("/home/bell"),runtime=path.dirname(data);
  const profiles=service.volumes.filter(v=>v.target==="/app/src/distribution-profile.mjs");
  if(profiles.length>1||profiles.some(v=>v.type!=="bind"||v.read_only!==true||v.bind?.create_host_path!==false))throw Error();
  if(data!==path.join(runtime,"data")||home!==path.join(runtime,"home")||service.volumes.some(v=>
    v.type==="bind"&&(saved===path.resolve(v.source)||saved.startsWith(path.resolve(v.source)+path.sep))))throw Error();
  const stateMount=service.volumes.find(v=>v.target==="/srv/bellteam/state"),source=stateMount?.source;
  const definition=normal.volumes?.[source],volume=definition?.name;
  if(definition?.external!==true||typeof volume!=="string"||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(volume))throw Error();
  const cursor=service.volumes.filter(v=>v.target==="/home/bell/.local");
  if(cursor.length!==1||cursor[0].type!=="volume"||normal.volumes?.[cursor[0].source]?.name===volume)throw Error();
  for(const name of ["state","rooms","owner","logs","shared/tools/bellteam-settings","shared/tools/apns"]){
    const mounts=service.volumes.filter(v=>v.target==="/srv/bellteam/"+name),v=mounts[0];
    if(mounts.length!==1||v.type!=="volume"||v.source!==source||v.read_only||v.volume?.nocopy!==true||v.volume?.subpath!==name.split("/").at(-1))throw Error();
  }
  const control=service.volumes.filter(v=>v.target==="/run/bellteam-maintenance");
  if(control.length!==1||control[0].type!=="volume"||!control[0].read_only||control[0].source!==source
    ||control[0].volume?.nocopy!==true||control[0].volume?.subpath)throw Error();
  service.image=image;
  const browser=normal.services["bellteam-browser"];
  if(browser){
    // The sidecar reports the digest it was started from; a reference without one reports none.
    const at=String(browser.image).indexOf("@sha256:");
    browser.environment={...browser.environment};delete browser.environment.BELLTEAM_BROWSER_IMAGE_DIGEST;
    if(at>=0)browser.environment.BELLTEAM_BROWSER_IMAGE_DIGEST=browser.image.slice(at+1);
  }
  const m=maintenance.services["state-maintenance"],runtimeBind=m.volumes.find(v=>v.target==="/srv/bellteam-runtime"),privateMount=m.volumes.find(v=>v.target==="/srv/bellteam-private");
  if(m.volumes.length!==2||runtimeBind?.type!=="bind"||runtimeBind.read_only||privateMount?.type!=="volume"||privateMount.read_only
    ||privateMount.volume?.nocopy!==true||privateMount.volume?.subpath)throw Error();
  m.image=image;runtimeBind.source=runtime;
  maintenance.volumes={[privateMount.source]:{external:true,name:volume}};
  if(selected.includes("@sha256:"))normal["x-bellteam-image-ref"]=selected;
  console.log(normal.name);
  for(const model of [normal,maintenance])console.log(JSON.stringify(model,(_k,v)=>typeof v==="string"?v.replaceAll("$",()=>"$$"):v));
}catch{console.error("SERVER_STATE_CONFIG_UNAVAILABLE");process.exitCode=1}
' "$image" "$saved" "$selected_image" > "$staging/models.jsonl"
  sed -n '2p' "$staging/models.jsonl" > "$saved/normal.json"
  sed -n '3p' "$staging/models.jsonl" > "$saved/compose.state-maintenance.json"
  bundled=0
  docker run --pull never --rm --network none --read-only --entrypoint /usr/local/bin/node "$image" \
    -e 'process.exit(require("fs").existsSync("/app/scripts/module-update-compose.mjs")?0:75)' || bundled=$?
  case "$bundled" in
    0)
      docker run --pull never --rm -i --network none --read-only --entrypoint /usr/local/bin/node "$image" \
        /app/scripts/module-update-compose.mjs < "$saved/normal.json" > "$staging/module-models.jsonl"
      sed -n '1p' "$staging/module-models.jsonl" > "$saved/normal.json"
      if [ "$(sed -n '2p' "$staging/module-models.jsonl")" != null ]; then
        sed -n '2p' "$staging/module-models.jsonl" > "$saved/module-installer.json"
      fi;;
    75) echo MODULE_INSTALLER_NOT_BUNDLED >&2;;
    *) echo MODULE_INSTALLER_MODEL_UNAVAILABLE >&2; exit 1;;
  esac
  updater=0
  docker run --pull never --rm --network none --read-only --entrypoint /usr/local/bin/node "$image" \
    -e 'process.exit(require("fs").existsSync("/app/scripts/container-update-compose.mjs")?0:75)' || updater=$?
  case "$updater" in
    0)
      docker run --pull never --rm -i --network none --read-only --entrypoint /usr/local/bin/node "$image" \
        /app/scripts/container-update-compose.mjs < "$saved/normal.json" > "$staging/container-models.jsonl"
      sed -n '1p' "$staging/container-models.jsonl" > "$saved/normal.json"
      if [ "$(sed -n '2p' "$staging/container-models.jsonl")" != null ]; then
        sed -n '2p' "$staging/container-models.jsonl" > "$saved/container-updater.json"
      fi;;
    75) echo CONTAINER_UPDATER_NOT_BUNDLED >&2;;
    *) echo CONTAINER_UPDATER_MODEL_UNAVAILABLE >&2; exit 1;;
  esac
fi
cp "$saved/compose.state-maintenance.json" "$staging/compose.state-maintenance.json"
COMPOSE_FILE="$saved/normal.json"
export COMPOSE_FILE
project=$(docker compose config --format json | docker run --pull never --rm -i --network none --read-only \
  --entrypoint /usr/local/bin/node "$image" -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.name)')
case "$project" in ''|*[!a-zA-Z0-9_.-]*) echo SERVER_STATE_PROJECT_INVALID >&2; exit 1;; esac
COMPOSE_PROJECT_NAME=$project
if "$recovery"; then
  # A maintenance container left by a killed installer belongs to the daemon and may still be writing; a killed migration is resumable.
  leftover=$(docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.service=state-maintenance --filter label=com.docker.compose.oneoff=True)
  if [ -n "$leftover" ]; then docker rm -f $leftover; fi
fi
export COMPOSE_PROJECT_NAME
# The frozen maintenance model carries the selected volume across updates and recovery.
docker run --pull never --rm -i --network none --read-only --entrypoint /usr/local/bin/node "$image" -e '
const fs=require("node:fs"),path=require("node:path");
try{const d=JSON.parse(fs.readFileSync(0,"utf8").replaceAll("$$","$")),v=d.services["state-maintenance"].volumes;
 const bind=v.find(m=>m.target==="/srv/bellteam-runtime"),privateMount=v.find(m=>m.target==="/srv/bellteam-private"),volume=d.volumes?.[privateMount?.source];
 if(v.length!==2||bind?.type!=="bind"||!path.isAbsolute(bind.source)||/[\r\n]/.test(bind.source)||volume?.external!==true
   ||typeof volume.name!=="string"||! /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(volume.name))throw Error();
 console.log(bind.source);console.log(volume.name);
}catch{console.error("SERVER_STATE_CONFIG_UNAVAILABLE");process.exitCode=1}
' < "$saved/compose.state-maintenance.json" > "$staging/storage.txt"
runtime=$(sed -n '1p' "$staging/storage.txt")
state_volume=$(sed -n '2p' "$staging/storage.txt")
if [ "${BELLTEAM_CONTAINER_UPDATE_WORKER:-}" = 1 ]; then
  # The worker has no data/HOME mount; Docker resolves the selected runtime on its host.
  docker run --pull never --rm --network none --read-only --user 0:0 \
    --mount "type=bind,source=$runtime,target=/runtime" --entrypoint /usr/local/bin/node "$image" \
    -e 'require("fs").mkdirSync("/runtime/server-only",{recursive:true})'
else
  # An older installer created runtime/ through Docker (root-owned): make only server-only the same way and hand it to this user.
  mkdir -p "$runtime/server-only" 2>/dev/null || docker run --pull never --rm --network none --read-only --user 0:0 \
    --mount "type=bind,source=$runtime,target=/runtime" --entrypoint /usr/local/bin/node "$image" \
    -e 'const fs=require("fs");fs.mkdirSync("/runtime/server-only",{recursive:true});fs.chownSync("/runtime/server-only",Number(process.argv[1]),Number(process.argv[2]))' "$(id -u)" "$(id -g)"
fi
docker volume ls --format '{{.Name}}' > "$staging/volume-names.txt"
if grep -Fx "$state_volume" "$staging/volume-names.txt" >/dev/null; then
  docker volume inspect "$state_volume" > "$staging/volume.json"
else
  if "$recovery"; then echo SERVER_STATE_VOLUME_MISSING >&2; exit 1; fi
  # Test enforcement, not the ownership metadata emulated by Desktop bind mounts.
  probe=$(mktemp -d "$runtime/server-only/.probe-XXXXXX")
  docker run --pull never --rm --network none --read-only --user 0:0 \
    --mount "type=bind,source=$probe,target=/probe" --entrypoint /usr/local/bin/node "$image" -e '
const fs=require("fs");fs.mkdirSync("/probe/closed",{mode:0o700});fs.writeFileSync("/probe/closed/secret","probe",{mode:0o600});'
  probe_result=0
  docker run --pull never --rm --network none --read-only --user 1000:1000 \
    --mount "type=bind,source=$probe,target=/probe" --entrypoint /usr/local/bin/node "$image" -e '
const fs=require("fs");let denied=0;for(const f of [()=>fs.readdirSync("/probe/closed"),()=>fs.readFileSync("/probe/closed/secret")]){
 try{f()}catch(e){if(e.code!=="EACCES")process.exit(1);denied++}}
process.exit(denied===2?75:0);' || probe_result=$?
  docker run --pull never --rm --network none --read-only --user 0:0 \
    --mount "type=bind,source=$probe,target=/probe" --entrypoint /usr/local/bin/node "$image" -e 'require("fs").rmSync("/probe/closed",{recursive:true,force:true})'
  rmdir "$probe"
  probe=
  case "$probe_result" in
    75)
      mkdir -p "$runtime/server-only/state-data"
      docker volume create --driver local --label "com.docker.compose.project=$project" \
        --opt type=none --opt o=bind --opt "device=$runtime/server-only/state-data" "$state_volume" >/dev/null;;
    0) docker volume create --driver local --label "com.docker.compose.project=$project" "$state_volume" >/dev/null;;
    *) echo SERVER_STATE_PERMISSION_PROBE_FAILED >&2; exit 1;;
  esac
  docker volume inspect "$state_volume" > "$staging/volume.json"
fi
cat "$staging/volume.json" | docker run --pull never --rm -i --network none --read-only --entrypoint /usr/local/bin/node "$image" -e '
try{const a=JSON.parse(require("fs").readFileSync(0,"utf8")),[name,project,runtime]=process.argv.slice(1),v=a[0],rawOptions=v?.Options,o=rawOptions??{};
 if(a.length!==1||v.Name!==name||v.Driver!=="local"||v.Labels?.["com.docker.compose.project"]!==project
   ||!(rawOptions===null||typeof rawOptions==="object"&&!Array.isArray(rawOptions)))throw Error();
 if(Object.keys(o).length&&!(Object.keys(o).length===3&&o.type==="none"&&o.o==="bind"&&o.device===runtime+"/server-only/state-data"))throw Error();
}catch{console.error("SERVER_STATE_VOLUME_FOREIGN");process.exitCode=1}
' "$state_volume" "$project" "$runtime"
stopped_container=$(docker compose ps --all --quiet --no-trunc bellteam)
case "$stopped_container" in *[!a-f0-9]*) echo SERVER_STATE_CONTAINER_ID_INVALID >&2; exit 1;; esac
[ -z "$stopped_container" ] || [ "${#stopped_container}" -eq 64 ] || { echo SERVER_STATE_CONTAINER_ID_INVALID >&2; exit 1; }

capture_previous() {
  docker container inspect "$stopped_container" > "$saved/previous-runtime.json" || return 1
  if [ -n "${BELLTEAM_PREVIOUS_COMPOSE:-}" ]; then
    # Internal deploy captures the original model/profile before updating checkout.
    previous_dir=$(dirname "$BELLTEAM_PREVIOUS_COMPOSE")
    cp "$BELLTEAM_PREVIOUS_COMPOSE" "$saved/previous-normal.json" || return 1
    cp "$previous_dir/previous-runtime.json" "$saved/previous-runtime.json" || return 1
    return
  fi
  old_image=$(docker container inspect --format '{{.Image}}' "$stopped_container") || return 1
  old_ref=$(docker container inspect --format '{{.Config.Image}}' "$stopped_container") || return 1
  old_files=$(docker container inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$stopped_container") || return 1
  old_working=$(docker container inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$stopped_container") || return 1
  old_project=$(docker container inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$stopped_container") || return 1
  old_hash=$(docker container inspect --format '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$stopped_container") || return 1
  old_env=$(docker container inspect --format '{{index .Config.Labels "com.docker.compose.project.environment_file"}}' "$stopped_container") || return 1
  [ "$old_project" = "$project" ] || return 1
  case "$old_files" in
    */installation/work/.bellteam-compose.*/normal.json|*/installation/work/.bellteam-compose.*/previous-normal.json)
      # A Web update stores its frozen model in a root-only Docker volume.
      docker volume inspect --format '{{json .}}' "$project-container-updater" > "$staging/previous-updater-volume.json" || return 1
      docker run --pull never --rm -i --network none --read-only --user 0:0 \
        --mount "type=volume,source=$project-container-updater,target=/updater,readonly,volume-nocopy" \
        --entrypoint /usr/local/bin/node "$image" /app/scripts/read-container-update-normal.mjs \
        "$project" "$old_working" "$old_files" < "$staging/previous-updater-volume.json" > "$saved/previous-model.json" || return 1;;
    *)
    case "$old_working" in /*) [ -d "$old_working" ] || return 1;; *) return 1;; esac
    case "$old_files" in
      "$old_working/compose.yaml"|"$old_working/compose.yaml",*)
        # COMPOSE_FILE=compose.yaml:compose.override.yaml... (README) lists every file; the first is the shipped compose.yaml, the others
        # are the user's own files and must still exist. The config-hash check below proves this model equals the one the container was made from.
        rest=
        case "$old_files" in *,*) rest=${old_files#*,};; esac
        docker run --pull never --rm --network none --read-only --entrypoint /bin/cat "$old_image" /app/compose.yaml > "$saved/previous-compose.yaml" || return 1
        set -- -f "$saved/previous-compose.yaml"
        if [ -n "$rest" ]; then
          saved_ifs=$IFS; IFS=,; set -f
          for extra in $rest; do
            case "$extra" in "$old_working"/*) [ -f "$extra" ] || { IFS=$saved_ifs; set +f; return 1; }; set -- "$@" -f "$extra";; *) IFS=$saved_ifs; set +f; return 1;; esac
          done
          IFS=$saved_ifs; set +f
        fi;;
      */.bellteam-compose.*/normal.json|*/.bellteam-compose.*/previous-normal.json|*/.bellteam-repair.*/normal.json)
        # existing-install-repair.md leaves the live model in <install>/.bellteam-repair.*/normal.json.
        [ -f "$old_files" ] || return 1
        old_install=$(dirname "$(dirname "$old_files")")
        [ "$old_working" = "$old_install" ] || [ "$old_working" = "$(dirname "$old_files")" ] || return 1
        set -- -f "$old_files";;
      *) return 1;;
    esac
    case "$old_env" in ''|'<no value>') old_env="$old_working/.env"; [ -f "$old_env" ] || old_env=/dev/null;; esac
    BELLTEAM_SERVER_IMAGE="$old_ref" docker compose --project-directory "$old_working" -p "$old_project" \
      --env-file "$old_env" "$@" config --format json > "$saved/previous-model.json" || return 1
      ;;
  esac
  hash=$(docker compose -p "$project" -f "$saved/previous-model.json" config --hash bellteam) || return 1
  [ "$hash" = "bellteam $old_hash" ] || return 1
  profile=$(docker container inspect --format '{{range .Mounts}}{{if eq .Destination "/app/src/distribution-profile.mjs"}}{{.Type}} {{.RW}}{{end}}{{end}}' "$stopped_container") || return 1
  if [ -n "$profile" ]; then
    [ "$profile" = 'bind false' ] || return 1
    docker exec "$stopped_container" /bin/cat /app/src/distribution-profile.mjs > "$saved/previous-profile.mjs" || return 1
    chmod 644 "$saved/previous-profile.mjs" || return 1
  fi
  {
    printf '['; cat "$saved/previous-runtime.json"; printf ','; cat "$saved/previous-model.json"; printf ']'
  } | docker run --pull never --rm -i --network none --read-only --entrypoint /usr/local/bin/node "$image" -e '
const fs=require("node:fs");
try {
 const [runtimeRaw,modelRaw]=JSON.parse(fs.readFileSync(0,"utf8"));
 const runtime=runtimeRaw[0],model=JSON.parse(JSON.stringify(modelRaw).replaceAll("$$","$"));
 const [saved,selected]=process.argv.slice(1),service=model.services.bellteam;
 if(service.image!==runtime.Config.Image||!/^sha256:[a-f0-9]{64}$/.test(runtime.Image))throw Error();
 const profile=runtime.Mounts.find(v=>v.Destination==="/app/src/distribution-profile.mjs");
 if(profile){const bind=service.volumes.find(v=>v.target===profile.Destination);
   if(bind?.type!=="bind"||!bind.read_only||bind.source!==profile.Source||profile.RW)throw Error();
   bind.source=saved+"/previous-profile.mjs";}
 service.image=runtime.Image;
 console.log(JSON.stringify(model,(_k,v)=>typeof v==="string"?v.replaceAll("$",()=>"$$"):v));
}catch{console.error("SERVER_STATE_PREVIOUS_MODEL_UNVERIFIED");process.exitCode=1}
' "$saved" "$old_image" > "$saved/previous-normal.json.tmp" || return 1
  mv "$saved/previous-normal.json.tmp" "$saved/previous-normal.json" || return 1
}
if ! "$recovery" && [ -n "$stopped_container" ]; then
  if capture_previous; then :; else
    rm -f "$saved/previous-normal.json"
    keep_saved=true
    echo SERVER_STATE_PREVIOUS_MODEL_UNVERIFIED >&2
    # Nothing was stopped yet. The usual cause is a COMPOSE_FILE file edited after the container was made, or a file moved away.
    echo 'まだ何も止めていません。COMPOSE_FILE に並べたoverride等を、起動した時のまま設置フォルダに戻して、もう一度 sh install.sh を実行してください。' >&2
    exit 1
  fi
fi

direction=to-server
if "$recovery"; then
  direction=$(cat "$saved/previous-normal.json" | docker run --pull never --rm -i --network none --read-only \
    --entrypoint /usr/local/bin/node "$image" -e '
try{const d=JSON.parse(require("fs").readFileSync(0,"utf8").replaceAll("$$","$"));
 console.log(d.services.bellteam.volumes.some(v=>v.target==="/srv/bellteam/state")?"to-server":"to-legacy")
}catch{process.exitCode=1}')
  # Confirm both pinned generations are present before stopping or changing data.
  old_image=$(docker compose -f "$saved/previous-normal.json" config --format yaml | awk '
  /^services:$/ { services=1; next }
  services && /^[^ ]/ { services=0 }
  services && /^  bellteam:$/ { server=1; next }
  server && /^  [^ ]/ { server=0 }
  server && /^    image: / { value=substr($0,12); gsub(/^["\047]|["\047]$/, "", value); print value; exit }
')
  docker image inspect "$old_image" >/dev/null
fi
if [ -n "$stopped_container" ]; then
  docker container inspect "$stopped_container" > "$staging/current-runtime.json"
  if [ -f "$saved/previous-normal.json" ]; then
    {
      printf '['; cat "$saved/normal.json"; printf ','; cat "$saved/previous-normal.json";
      printf ','; cat "$saved/previous-runtime.json"; printf ','; cat "$staging/current-runtime.json"; printf ']'
    } | docker run --pull never --rm -i --network none --read-only --entrypoint /usr/local/bin/node "$image" -e '
const fs=require("node:fs");
try{
 const [normalRaw,oldRaw,originalRaw,currentRaw]=JSON.parse(fs.readFileSync(0,"utf8"));
 const normal=JSON.parse(JSON.stringify(normalRaw).replaceAll("$$","$")),old=JSON.parse(JSON.stringify(oldRaw).replaceAll("$$","$"));
 const original=Array.isArray(originalRaw)?originalRaw[0]:originalRaw,current=currentRaw[0],saved=process.argv[1];
 const a=normal.services.bellteam,b=old.services.bellteam;
 const bind=(s,t)=>{const m=s.volumes.filter(v=>v.target===t);if(m.length!==1)return null;return m[0]};
 for(const t of ["/home/bell","/srv/bellteam"]){const x=bind(a,t),y=bind(b,t);
  if(x?.type!=="bind"||y?.type!=="bind"||x.source!==y.source)throw Error();}
 const cursor=(m,s)=>{const x=bind(s,"/home/bell/.local");if(x?.type!=="volume")throw Error();return m.volumes[x.source].name};
 if(cursor(normal,a)!==cursor(old,b)||old.name!==normal.name||b.image!==original.Image)throw Error();
 const privateState=(m,s)=>{const x=bind(s,"/srv/bellteam/state");return x?.type==="volume"?m.volumes[x.source]?.name:null};
 if(privateState(old,b)!==null&&privateState(normal,a)!==privateState(old,b))throw Error();
 // Compose restarts an unchanged container without replacing its ID or original config-file label.
 const labels=current.Config.Labels??{},sameOriginal=current.Id===original.Id&&current.Image===original.Image;
 if(labels["com.docker.compose.project"]!==normal.name||labels["com.docker.compose.service"]!=="bellteam"
   ||!sameOriginal&&!(current.Image===a.image&&labels["com.docker.compose.project.config_files"]===saved+"/normal.json"))throw Error();
}catch{console.error("SERVER_STATE_GENERATION_CHANGED");process.exitCode=1}
' "$saved"
  fi
fi

if ! "$recovery"; then
  resume_volume=$(cat "$saved/normal.json" | docker run --pull never --rm -i --network none --read-only \
    --entrypoint /usr/local/bin/node "$image" -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8").replaceAll("$$","$"));console.log(p.services.bellteam.environment?.AITERM_STATE_BASE==="/srv/bellteam-aiterm"?"enabled":"")')
  if [ -n "$resume_volume" ]; then
    docker run --pull never --rm --network none --read-only --entrypoint /bin/cat "$image" \
      /app/install-resume-state.sh > "$staging/install-resume-state.sh"
    . "$staging/install-resume-state.sh"
    resume_prepare
  elif [ -n "${BELLTEAM_RESUME_TARGETS_FILE:-}" ]; then
    echo RESUME_STATE_UNAVAILABLE >&2;exit 1
  fi
fi
if ! "$recovery" && grep -q BELLTEAM_PREFLIGHT_EXEMPT "$staging/scripts/assert-state-writers-stopped.sh"; then
  # Refuse before the Body is touched. An older selected image has no exemption and skips this.
  installer=$(docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=module-installer)
  if ! BELLTEAM_PREFLIGHT_EXEMPT="$stopped_container $installer" BELLTEAM_STOPPED_CONTAINER_ID= BELLTEAM_RESUME_SOURCE_VOLUME=$resume_source \
    sh "$staging/scripts/assert-state-writers-stopped.sh" --maintenance; then
    echo 'writer-preflight=failed'
    echo 'まだ何も止めていません。上に表示されたコンテナを止めるか直して、もう一度実行してください。' >&2
    exit 1
  fi
fi
keep_saved=true
printf 'saved-compose=%s\n' "$saved"
if [ -f "$saved/module-installer.json" ]; then
  termination=0
  docker run --pull never --rm --network none --read-only --entrypoint /usr/local/bin/node "$image" \
    -e 'process.exit(require("fs").existsSync("/app/scripts/module-worker-termination.py")?0:75)' || termination=$?
  case "$termination" in
    0)
      docker run --pull never --rm -i --network none --read-only --entrypoint /usr/local/bin/node "$image" \
        /app/scripts/module-update-compose.mjs --termination-helper < "$saved/normal.json" > "$saved/module-worker-termination.json"
      docker compose --project-directory "$PWD" -f "$saved/module-worker-termination.json" \
        run --pull never --rm --no-deps -T module-worker-termination;;
    *) echo MODULE_WORKER_TERMINATION_UNAVAILABLE >&2; exit 1;;
  esac
fi
if [ -n "$stopped_container" ]; then
  if ! "$recovery"; then
    # One bounded drain request to this exact body; every outcome continues to the already approved stop.
    quiesce_deadline=$(( $(date +%s) + 300 ))
    [ "$quiesce_deadline" -le "$quiesce_limit" ] || quiesce_deadline=$quiesce_limit
    quiesce=unconfirmed
    # The helper's own deadline bounds a live body; timeout also bounds an exec that never returns (frozen body/daemon).
    quiesce_wait=$(( quiesce_deadline - $(date +%s) + 5 ))
    if [ "$quiesce_wait" -gt 5 ] && answer=$(printf '{"requestId":"%s","containerId":"%s","deadline":%s000}\n' "$(basename "$saved")" "$stopped_container" "$quiesce_deadline" \
      | timeout --kill-after=5 "$quiesce_wait" docker exec -i --user 1001:1001 "$stopped_container" /usr/local/bin/node /app/scripts/body-quiesce-helper.mjs); then
      case "$answer" in
        *'"result":"drained"'*) quiesce=drained;;
        *'"result":"deadline"'*) quiesce=deadline;;
        *'"result":"unsupported"'*) quiesce=unsupported;;
      esac
    fi
    printf 'quiesce=%s\n' "$quiesce"
  fi
  docker stop --time 30 "$stopped_container"
  state=$(docker container inspect --format '{{.State.Running}} {{.State.Restarting}}' "$stopped_container")
  [ "$state" = 'false false' ] || { echo SERVER_STATE_STOP_UNCONFIRMED >&2; exit 1; }
  if ! "$recovery" || [ "$direction" = to-legacy ]; then
    docker update --restart no "$stopped_container"
    if [ -n "$resume_volume" ]; then resume_stopped;fi
    docker rm "$stopped_container"
    stopped_container=
  fi
fi
if "$recovery"; then
  resume_source=$(cat "$saved/previous-normal.json" | docker run --pull never --rm -i --network none --read-only \
    --entrypoint /usr/local/bin/node "$image" -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8").replaceAll("$$","$")),v=p.services.bellteam.volumes.find(m=>m.target==="/srv/bellteam-aiterm");console.log(v?p.volumes[v.source].name:"")')
fi
# Recovery moves data only back to the legacy layout after a mutation, or when an interrupted migration left data sealed.
data_moves=true
if "$recovery"; then
  if [ "$direction" != to-legacy ] || [ -e "$saved/state-untouched" ]; then
    sealed=0
    docker run --pull never --rm --network none --read-only --user 0:0 --mount "type=bind,source=$runtime,target=/runtime,readonly" \
      --entrypoint /usr/local/bin/node "$image" -e 'const i=require("fs").lstatSync("/runtime/data",{throwIfNoEntry:false});process.exit(i&&i.isDirectory()?0:75)' || sealed=$?
    case "$sealed" in
      0) data_moves=false;;
      75) ;;
      *) echo SERVER_STATE_LAYOUT_INVALID >&2; exit 1;;
    esac
  fi
fi
if "$data_moves"; then
  BELLTEAM_STOPPED_CONTAINER_ID=$stopped_container BELLTEAM_RESUME_SOURCE_VOLUME=$resume_source \
    sh "$staging/scripts/assert-state-writers-stopped.sh" --maintenance
fi

maintenance() {
  docker compose --project-directory "$PWD" -f "$saved/compose.state-maintenance.json" \
    -p "$project" run --pull never --rm --no-deps -T state-maintenance "$1"
}
# Synced before the first mutation: a lost unlink would read as "untouched".
if ! "$recovery"; then rm -f "$saved/state-untouched"; sync; fi
if [ -n "$resume_volume" ]; then resume_initialize;fi
if "$data_moves"; then
  maintenance prepare
  if [ -n "$resume_volume" ]; then resume_capture;fi
  maintenance "$direction"
fi
if "$recovery"; then
  # A sidecar that the failed run added is removed (its profile volume stays); it would otherwise keep restarting.
  if docker compose config --services | grep -qx bellteam-browser \
    && ! COMPOSE_FILE="$saved/previous-normal.json" docker compose config --services | grep -qx bellteam-browser; then
    docker compose --project-directory "$PWD" rm -sf bellteam-browser || echo '内蔵ブラウザのコンテナを削除できませんでした。' >&2
  fi
  COMPOSE_FILE="$saved/previous-normal.json"
  export COMPOSE_FILE
else
  if sh "$staging/scripts/update-cursor.sh"; then :; else
    result=$?
    echo 'Cursorの更新に失敗しました。BellTeamは停止したままです。表示されたエラーを確認してください。' >&2
    exit "$result"
  fi
fi
services=$(docker compose --project-directory "$PWD" config --services)
core=$(printf '%s\n' "$services" | grep -vx bellteam-browser)
# Sidecar first: recreated after the body it would cut the new body's first browser calls (bug-ade188e47021-r8).
if printf '%s\n' "$services" | grep -qx bellteam-browser \
  && ! docker compose --project-directory "$PWD" up -d --wait --wait-timeout 120 --pull never bellteam-browser; then
  echo '内蔵ブラウザを起動できませんでした。BellTeam本体の起動は続けます。' >&2
fi
docker compose --project-directory "$PWD" up -d --wait --wait-timeout 300 --pull never $core
if ! "$recovery" && [ -f "$saved/module-installer.json" ]; then
  if ! docker compose --project-directory "$PWD" -f "$saved/module-installer.json" \
    up -d --wait --wait-timeout 300 --pull never; then
    echo MODULE_INSTALLER_START_FAILED >&2; exit 1
  fi
fi
if "$recovery" && [ "$direction" = to-server ] && [ -f "$saved/module-installer.json" ]; then
  # The forward run removed the previous installer; start it again from the previous image.
  restore=0
  docker run --pull never --rm --network none --read-only --entrypoint /usr/local/bin/node "$old_image" \
    -e 'process.exit(require("fs").existsSync("/app/scripts/module-update-compose.mjs")?0:75)' || restore=$?
  case "$restore" in
    0)
      docker run --pull never --rm -i --network none --read-only --entrypoint /usr/local/bin/node "$old_image" \
        /app/scripts/module-update-compose.mjs < "$saved/previous-normal.json" > "$staging/previous-module-models.jsonl" \
        || { echo MODULE_INSTALLER_RESTORE_FAILED >&2; exit 1; }
      sed -n '2p' "$staging/previous-module-models.jsonl" > "$saved/previous-module-installer.json"
      if [ "$(cat "$saved/previous-module-installer.json")" != null ] && ! docker compose --project-directory "$PWD" \
        -f "$saved/previous-module-installer.json" up -d --wait --wait-timeout 300 --pull never; then
        echo MODULE_INSTALLER_RESTORE_FAILED >&2; exit 1
      fi;;
    75) ;;
    *) echo MODULE_INSTALLER_RESTORE_FAILED >&2; exit 1;;
  esac
fi
if ! "$recovery" && [ -f "$saved/container-updater.json" ]; then
  # The receiver reads config.json only at start; recreate it so a same-image rerun applies a changed channel.
  if ! docker compose --project-directory "$PWD" -f "$saved/container-updater.json" \
    run --pull never --rm --no-deps -T container-updater --configure < "$saved/normal.json" \
    || ! docker compose --project-directory "$PWD" -f "$saved/container-updater.json" \
      up -d --force-recreate --wait --wait-timeout 300 --pull never; then
    echo CONTAINER_UPDATER_START_FAILED >&2; exit 1
  fi
fi
endpoint=$(docker compose port bellteam 4180)
port=${endpoint##*:}
case "$endpoint" in
  0.0.0.0:*|\[::\]:*) url="http://localhost:$port" ;;
  *) url="http://$endpoint" ;;
esac
printf '\nBellTeamを起動しました。BellTeamのアプリの接続先に %s を指定してください（ブラウザ版は終了しました）。\n' "$url"
# BELLTEAM_INSTALL_LAN_OUTPUT_START
lan_ip=
if [ -n "${BELLTEAM_INSTALL_LAN_IP-}" ]; then
  lan_ip=$BELLTEAM_INSTALL_LAN_IP
else
  lan_ip=$(
    (
      if command -v ipconfig >/dev/null 2>&1; then
        for iface in en0 en1; do
          ipconfig getifaddr "$iface" 2>/dev/null && exit 0
        done
      fi
      if command -v ip >/dev/null 2>&1; then
        ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}'
      elif command -v hostname >/dev/null 2>&1; then
        hostname -I 2>/dev/null | awk '{print $1}'
      fi
    ) 2>/dev/null || :
  )
fi
lan_ip=$(printf '%s' "$lan_ip" | tr -d '\r\n' | awk '{print $1}')
printf 'iPhone・iPad・別のMacなどからは、このマシンのLANアドレスの%s番へ接続できます。\n' "$port"
case "$lan_ip" in
  ''|*[!0-9.]*|.*|*.|*..*|127.*|0.*|169.254.*) ;;
  [0-9]*.[0-9]*.[0-9]*.[0-9]*)
    if [ "$(printf '%s' "$lan_ip" | awk -F. 'NF==4 && $1<=255 && $2<=255 && $3<=255 && $4<=255 {print 1}')" = 1 ]; then
      lan_url="http://${lan_ip}:${port}"
      printf 'このマシンのLAN接続先候補: %s\n' "$lan_url"
      if { [ -t 1 ] || [ "${BELLTEAM_INSTALL_QR-}" = 1 ]; } && [ "${BELLTEAM_INSTALL_QR-}" != 0 ] && command -v qrencode >/dev/null 2>&1; then
        printf '\nスマホのアプリで接続先を入力する代わりに、下のQRコードも使えます（%s）:\n' "$lan_url"
        qrencode -t ANSIUTF8 "$lan_url" 2>/dev/null || :
      fi
    fi
    ;;
esac
# BELLTEAM_INSTALL_LAN_OUTPUT_END
printf 'アプリで最初に使うAIを選び、公式サイトで認証すると、案内役との会話が始まります。\n'
printf '保存設定: %s\n' "$saved"
