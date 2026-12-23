#!/usr/bin/env bash
# Web Push E2E stack: a throwaway Open WebUI and the Cloudflare Worker example
# under `wrangler dev`, in front of it. Usage:
#   e2e/stack.sh up <run_dir> <pipe_build>    # pipe_build: an openclaw_pipe.py with _publish_chat_finished
#   e2e/stack.sh down <run_dir> [passed|failed]   # passed: the run's data folder goes, the logs stay. Otherwise all stays
#   e2e/stack.sh offline <run_dir> 0|1      # the Worker's OFFLINE switch, Worker restarted
#   e2e/stack.sh chats <run_dir> 0|1        # its CHAT_CACHE switch (kept chats), the same way
# Ports: OWUI 18780, Worker 18787, its inspector 18797 (wrangler's default 9229 may be another stack's).
# E2E_OWUI_PORT / E2E_WORKER_PORT / E2E_INSPECTOR_PORT, with E2E_NAME for the container and unit, give a
# second stack that can run beside another; the test reads E2E_OWUI and E2E_BASE the same way.
# Needs docker, bun or npx, uv.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); root=$(dirname "$here")
cmd=$1; run=$2
OWUI_IMAGE=${OWUI_IMAGE:-ghcr.io/open-webui/open-webui:v0.14.3}
name=${E2E_NAME:-owui-webpush-e2e}
owui_port=${E2E_OWUI_PORT:-18780}; worker_port=${E2E_WORKER_PORT:-18787}; inspector_port=${E2E_INSPECTOR_PORT:-18797}
# The Worker's unit: a NEW name for every start ($name-wrangler-<ns>). Reusing one name raced WSL's systemd, which
# can keep a stopped transient unit loaded for a moment ("Unit ... was already loaded", ELI-610); a fresh name cannot
# clash, so nothing has to wait for the old one to unload. `systemctl stop` returns once the old process has exited
# (its port is free); the glob also reaches units of runs older than this change.
stop_workers() {
  systemctl --user stop "$name-wrangler*" 2>/dev/null || true
  systemctl --user reset-failed "$name-wrangler*" 2>/dev/null || true
}
# In every run folder `up` makes: the stack's name and its image. `down` empties no folder without it.
mark=$run/.web-push-e2e-run
if [ "$cmd" = down ]; then
  result=${3:-}
  case $result in passed|failed|"") ;; *) echo "down: the result is passed or failed, not '$result'" >&2; exit 1 ;; esac
  if [ -f "$mark" ] && docker inspect "$name" >/dev/null 2>&1; then docker logs "$name" > "$run/owui.log" 2>&1 || true; fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  stop_workers
  [ "$result" = passed ] || exit 0
  made_by=; image=
  if [ -f "$mark" ]; then { read -r made_by; read -r image; } < "$mark"; fi
  if [ "$made_by" != "$name" ] || [ -z "$image" ] || [ -L "$run/data" ]; then
    echo "down: $run is not a run folder of the stack $name, nothing removed" >&2
    exit 1
  fi
  [ -d "$run/data" ] || exit 0
  # The container wrote these files as root: a container removes them, so it works for any user.
  docker run --rm --network none -v "$(realpath "$run/data"):/data" --entrypoint find "$image" /data -mindepth 1 -delete
  rmdir "$run/data"
  exit 0
fi
# Wait for the first line matching $1 that a follower command ($2...) prints;
# the follower is stopped then. The timeout is a safety net, never expected to
# expire.
first_match() {
  local pattern=$1 line; shift
  coproc FOLLOW { exec "$@"; }
  local pid=$FOLLOW_PID
  while read -r -t 300 line <&"${FOLLOW[0]}"; do
    if [[ $line == *$pattern* ]]; then kill "$pid" 2>/dev/null || true; return 0; fi
  done
  kill "$pid" 2>/dev/null || true
  echo "no '$pattern' from: $*" >&2
  return 1
}
# The Worker under wrangler dev, from the config in $run/worker; ready when it says so.
start_worker() {
  : > "$run/wrangler.log"
  systemd-run --user --unit "$name-wrangler-$(date +%s%N)" --working-directory "$run/worker" --setenv=PATH="$PATH" \
    -p StandardOutput="append:$run/wrangler.log" -p StandardError="append:$run/wrangler.log" \
    bunx wrangler@4.45.0 dev --port "$worker_port" --inspector-port "$inspector_port" --ip 127.0.0.1 --local-upstream "127.0.0.1:$owui_port" >/dev/null
  first_match "Ready on" tail -n +1 -F "$run/wrangler.log"
}
if [ "$cmd" = offline ] || [ "$cmd" = chats ]; then
  var=OFFLINE; [ "$cmd" = chats ] && var=CHAT_CACHE
  sed -i "s/\"$var\": \"[01]\"/\"$var\": \"$3\"/" "$run/worker/wrangler.jsonc"
  stop_workers
  start_worker
  exit 0
fi
# A port another stack (or any process) already listens on: refuse now, naming it, instead of a Worker or Open WebUI
# that fails to bind and a test that then talks to the other one.
for port in "$owui_port" "$worker_port" "$inspector_port"; do
  if ss -ltn "sport = :$port" | grep -q LISTEN; then
    echo "port $port is already in use, by another stack or process, or by an earlier run of this one (E2E_NAME=$name: stack.sh down <run_dir> stops it); the ports are E2E_OWUI_PORT / E2E_WORKER_PORT / E2E_INSPECTOR_PORT" >&2
    exit 1
  fi
done
pipe_build=$(realpath "$3")
if [ ! -f "$mark" ] && [ -e "$run/data" ]; then
  echo "$run has a data folder this script did not make: give up a new folder" >&2
  exit 1
fi
mkdir -p "$run"
printf '%s\n' "$name" "$OWUI_IMAGE" > "$mark"
mkdir -p "$run/data" "$run/keys" "$run/pipe" "$run/worker/src"
cp "$pipe_build" "$run/pipe/openclaw_pipe.py"
uv run -q --with cryptography python "$here/vapid_keys.py" "$run/keys"
# On a host with a batch.slice for background work (low CPU weight, memory.high), the throwaway Open WebUI goes there
# rather than into system.slice beside the services the host protects.
parent=(); [ -d /sys/fs/cgroup/batch.slice ] && parent=(--cgroup-parent=batch.slice)
since=$(date +%s)
# WEBUI_URL is the origin Open WebUI sees, not the page's: stack_entry.js gives every same-origin request the upstream's
# origin. 0.14.2+ signs a cookie socket in only from WEBUI_URL's origin.
# RAG_EMBEDDING_ENGINE: no local embedding model. The image has one under data/cache, the empty data folder hides it, and
# Open WebUI would download 889 MB for every run. No test embeds anything, so the engine named here is never called.
# (0.14 calls it EMBEDDING_ENGINE and keeps this name as its alias; 0.13 knows only this one.)
docker run -d --name "$name" "${parent[@]}" -p "127.0.0.1:$owui_port:8080" \
  -e WEBUI_SECRET_KEY=e2e-secret -e ENABLE_SIGNUP=true -e "WEBUI_URL=http://127.0.0.1:$owui_port" \
  -e ENABLE_VERSION_UPDATE_CHECK=false -e RAG_EMBEDDING_ENGINE=openai \
  -v "$run/data:/app/backend/data" -v "$run/keys:/mnt/keys:ro" -v "$run/pipe:/mnt/pipe:ro" \
  "$OWUI_IMAGE" >/dev/null
# Ready on the image's own healthcheck turning healthy (docker's event).
[ "$(docker inspect -f '{{.State.Health.Status}}' "$name")" = healthy ] ||
  first_match healthy docker events --since "$since" --filter "container=$name" --filter "event=health_status: healthy"
# The Worker example, its two scripts and a dev config (no routes: wrangler dev sends every path to it).
cp "$root/examples/cloudflare-worker/src/index.js" "$here/stack_entry.js" "$run/worker/src/"
mkdir -p "$run/web"; cp "$root/web/oc-push.js" "$run/web/"
# The stack's worker also answers what it is still busy with (e2e/sw_inflight.js, tests only).
cat "$here/sw_inflight.js" "$root/web/oc-sw.js" > "$run/web/oc-sw.js"
sed -i 's#\.\./\.\./\.\./web/#../web/#' "$run/worker/src/index.js"
rm -rf "$run/worker/web"; mv "$run/web" "$run/worker/web"   # a second `up` on the same run dir would nest it
cat > "$run/worker/wrangler.jsonc" <<JSON
{ "name": "web-push-e2e", "main": "src/stack_entry.js", "compatibility_date": "2025-10-01",
  "rules": [{ "type": "Text", "globs": ["**/oc-sw.js", "**/oc-push.js"], "fallthrough": true }],
  "vars": { "VAPID_PUBLIC_KEY": "$(cat "$run/keys/public.b64")", "FUNCTION_ID": "web_push", "OFFLINE": "${E2E_OFFLINE:-1}",
            "CHAT_CACHE": "${E2E_CHAT_CACHE:-1}" } }
JSON
start_worker
echo "up: owui http://127.0.0.1:$owui_port worker http://localhost:$worker_port"
