#!/usr/bin/env bash
set -euo pipefail

engine=$1
image=$2
revision=$3
ARCHITECTURE=$4
platform=$5
VERSION=$6

[[ "$engine" == docker || "$engine" == podman ]]
"$engine" image inspect "$image" |
  bash scripts/check-app-release-image.sh "$revision" "$ARCHITECTURE" "$platform" "$VERSION" "${7:-}"

container="$("$engine" run --detach --pull=never --platform "$platform" --network none --cap-drop KILL \
  --env "EXPECTED_VERSION=$VERSION" --env MEITHEAL_DB_URL=file:/data/smoke.db "$image")"
cleanup() {
  local status=$?
  if [[ "$status" != 0 ]]; then "$engine" logs --tail 40 "$container" >&2 || true; fi
  "$engine" rm --force --volumes "$container" >/dev/null || status=1
  exit "$status"
}
trap cleanup EXIT

# The Supervisor service must never open household data as a local operator.
"$engine" exec "$container" bash -e -o pipefail -c '
  health="$(curl --silent --fail --max-time 2 --retry 30 --retry-connrefused --retry-delay 1 http://127.0.0.1:3000/api/health)"
  test "$health" = "{\"status\":\"degraded\",\"service\":\"meitheal-web\"}"
  for path in / /api/tasks /api/health/ /sign-in; do
    test "$(curl -s -o /dev/null -w "%{http_code}" --max-time 2 "http://127.0.0.1:3000$path")" = 503
  done
  test ! -e /data/smoke.db
'
"$engine" stop --time 20 "$container" >/dev/null
"$engine" rm --volumes "$container" >/dev/null
container="$("$engine" run --detach --pull=never --platform "$platform" --network none --cap-drop KILL \
  --entrypoint /run-local.sh --env MEITHEAL_MODE=local --env "EXPECTED_VERSION=$VERSION" \
  --env MEITHEAL_DB_URL=file:/data/smoke.db "$image")"

"$engine" exec "$container" bash -e -o pipefail -c '
  health="$(curl --silent --fail --max-time 2 --retry 30 --retry-connrefused --retry-delay 1 http://127.0.0.1:3000/api/health)"
  service_uid="$(id -u meitheal)"
  test "$service_uid" != 0
  managed_web_process() {
    local process_dir count=0 pid
    for process_dir in /proc/[0-9]*; do
      if tr "\000" "\n" 2>/dev/null <"$process_dir/cmdline" |
        grep -Fx -e scripts/serve.mjs -e dist/server/entry.mjs >/dev/null; then
        grep -Eq "^Uid:[[:space:]]+$service_uid[[:space:]]+$service_uid[[:space:]]" "$process_dir/status" || return 1
        grep -Eq "^CapEff:[[:space:]]+0+$" "$process_dir/status" || return 1
        pid=${process_dir##*/}
        count=$((count + 1))
      fi
    done
    test "$count" = 1 && printf "%s\n" "$pid"
  }
  before=$(managed_web_process)
  printf "%s" "$health" |
    node -e '\''const health = JSON.parse(require("node:fs").readFileSync(0)); if (health.version !== process.env.EXPECTED_VERSION || health.db_integrity !== "ok") process.exit(1)'\''
  curl -fsS http://127.0.0.1:3000/today > /dev/null
  # Exercise the packaged Settings reader from the same directory as the App.
  curl -fsS http://127.0.0.1:3000/settings > /tmp/settings.html
  grep -Fq "class=\"about-release__ver\"" /tmp/settings.html
  if [[ "$EXPECTED_VERSION" == 0.0.* ]]; then
    grep -Fq "v${EXPECTED_VERSION}</span>" /tmp/settings.html
  fi
  curl -fsS http://127.0.0.1:3000/api/frameworks |
    node -e '\''const {data} = JSON.parse(require("node:fs").readFileSync(0)); const ids = new Set(data.filter(f => f.source === "built-in").map(f => f.id)); if (!["rice", "ice", "eisenhower", "heart", "moscow", "wsjf", "ddd", "drice", "kcs"].every(id => ids.has(id))) process.exit(1)'\''
  collision_status="$(curl --silent --output /tmp/framework-collision.json --write-out "%{http_code}" \
    --json "{\"id\":\"rice\",\"name\":\"RICE\",\"archetype\":\"formula\",\"badgeThresholds\":[],\"formula\":\"reach\",\"fields\":[{\"key\":\"reach\",\"label\":\"Reach\",\"type\":\"number\",\"uiType\":\"number\",\"weight\":1,\"helpText\":\"\"}]}" \
    -H "Origin: http://127.0.0.1:3000" http://127.0.0.1:3000/api/frameworks)"
  test "$collision_status" = 409
  node -e '\''
    const origin = "http://127.0.0.1:3000"
    async function captureFixture() {
      const directory = await fetch(origin + "/api/boards", { redirect: "error" })
      if (!directory.ok) throw new Error("Smoke Board directory was unavailable")
      const session = directory.headers.get("x-meitheal-board-session")
      const { boards } = await directory.json()
      const board = Array.isArray(boards) && boards[0]
      if (!session || typeof board?.id !== "string") throw new Error("Smoke Board proof was unavailable")

      const response = await fetch(origin + "/api/tasks", {
        method: "POST",
        headers: {
          "Content-Type": "application/json", Origin: origin,
          "X-Meitheal-Board-Id": board.id, "X-Meitheal-Board-Session": session,
        },
        body: JSON.stringify({ title: "Release smoke fixture" }),
        redirect: "error",
      })
      if (response.status !== 201) throw new Error("Smoke task creation returned HTTP " + response.status)
      const task = await response.json()
      if (!task.id || task.title !== "Release smoke fixture") throw new Error("Smoke task receipt did not match")
    }
    captureFixture().catch(error => { console.error(error.message); process.exitCode = 1 })
  '\''
  sleep 6
  after=$(managed_web_process)
  test "$before" = "$after"
'
"$engine" exec --user meitheal --workdir /opt/meitheal/apps/web "$container" node scripts/migrate.mjs --check
stop_time=$(date -u +%Y-%m-%dT%H:%M:%SZ)
"$engine" stop --time 20 "$container" >/dev/null
test "$("$engine" inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$container")" = 'exited 0'
shutdown_log=$("$engine" logs --since "$stop_time" "$container" 2>&1)
grep -F '"event":"web.stopping","signal":"SIGTERM"' <<< "$shutdown_log" >/dev/null
