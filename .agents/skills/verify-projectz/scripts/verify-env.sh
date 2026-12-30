#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
RUN_BASE="/tmp/projectz-verify-run"
EVIDENCE_BASE="/tmp/projectz-verify-evidence"

usage() {
  cat >&2 <<'EOF'
Usage:
  verify-env.sh start [--run-id <id>] [--port <port>]
  verify-env.sh doctor <run-id>
  verify-env.sh seed <run-id>
  verify-env.sh stop <run-id>
EOF
  exit 2
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

validate_run_id() {
  local run_id="$1"
  if [[ -z "$run_id" || "$run_id" =~ [^A-Za-z0-9._-] ]]; then
    die "Invalid run-id: '$run_id'"
  fi
}

load_run_env() {
  local run_id="${1:-}"
  if [[ -z "$run_id" ]]; then
    usage
  fi
  validate_run_id "$run_id"
  local env_file="$RUN_BASE/$run_id/run.env"
  if [[ ! -f "$env_file" ]]; then
    die "Run environment not found: $env_file"
  fi
  # shellcheck disable=SC1090
  source "$env_file"
}

pick_free_port() {
  local exclude_csv="${1:-}"
  python3 - "$exclude_csv" <<'PY'
import socket, sys

excluded = {int(x) for x in sys.argv[1].split(",") if x}
for _ in range(50):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    if port not in excluded:
        print(port)
        sys.exit(0)
sys.exit(1)
PY
}

pgid_alive() {
  local pgid="$1"
  local pid="${2:-}"
  if [[ -n "$pgid" ]] && [[ -n "$(ps -g "$pgid" -o pid= 2>/dev/null || true)" ]]; then
    return 0
  fi
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  return 1
}

terminate_pgid() {
  local pgid="$1"
  local pid="${2:-}"
  if [[ -n "$pgid" ]]; then
    kill -TERM "-$pgid" 2>/dev/null || true
  fi
  if [[ -n "$pid" ]]; then
    kill -TERM "$pid" 2>/dev/null || true
  fi

  local i
  for ((i = 0; i < 20; i++)); do
    if ! pgid_alive "$pgid" "$pid"; then
      return 0
    fi
    sleep 0.25
  done

  if [[ -n "$pgid" ]]; then
    kill -KILL "-$pgid" 2>/dev/null || true
  fi
  if [[ -n "$pid" ]]; then
    kill -KILL "$pid" 2>/dev/null || true
  fi
  sleep 0.25
}

list_port_listen_pids() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN -Fp 2>/dev/null | sed -n 's/^p//p' || true
    return
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -H -ltnp "sport = :$port" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u || true
  fi
}

json_check() {
  local expr="$1"
  python3 -c "import json, sys; d = json.load(sys.stdin); sys.exit(0 if ($expr) else 1)"
}

cmd_start() {
  local run_id=""
  local port=""

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --run-id)
        [[ $# -ge 2 ]] || usage
        run_id="$2"
        shift 2
        ;;
      --port)
        [[ $# -ge 2 ]] || usage
        port="$2"
        shift 2
        ;;
      *)
        usage
        ;;
    esac
  done

  if [[ -z "$run_id" ]]; then
    run_id="$(date -u +%Y%m%dT%H%M%SZ)-$$"
  fi
  validate_run_id "$run_id"

  if [[ ! -d "$REPO_ROOT/node_modules" ]]; then
    die "Missing $REPO_ROOT/node_modules. Run 'npm ci' first."
  fi

  if [[ ! -f "$REPO_ROOT/web/dist/index.html" ]] || [[ -n "$(find "$REPO_ROOT/web/src" -type f -newer "$REPO_ROOT/web/dist/index.html" -print -quit)" ]]; then
    (cd "$REPO_ROOT" && npm run build:web) >&2
  fi

  if [[ -z "$port" ]]; then
    port="$(pick_free_port "8787")"
  elif ! [[ "$port" =~ ^[0-9]+$ ]]; then
    die "Invalid port: '$port'"
  fi
  local inspector_port
  inspector_port="$(pick_free_port "8787,$port")"

  local run_dir="$RUN_BASE/$run_id"
  local state_dir="$run_dir/wrangler-state"
  local evidence_dir="$EVIDENCE_BASE/$run_id"

  if [[ -e "$run_dir/run.env" ]]; then
    die "Run '$run_id' already exists at $run_dir"
  fi

  mkdir -p "$state_dir" "$evidence_dir"

  local pid=""
  local pgid=""
  local log_file="$run_dir/server.log"

  fail_start() {
    if [[ -f "$log_file" ]]; then
      echo "--- Last 40 lines of $log_file ---" >&2
      tail -n 40 "$log_file" >&2 || true
    fi
    if [[ -n "$pgid" || -n "$pid" ]]; then
      terminate_pgid "$pgid" "$pid"
    fi
    rm -rf "$run_dir"
    exit 1
  }

  if ! (cd "$REPO_ROOT" && CI=true npx wrangler d1 migrations apply agent-pm-db --local --persist-to "$state_dir" --force) >> "$log_file" 2>&1; then
    echo "ERROR: D1 migrations failed" >&2
    fail_start
  fi

  local base_url="http://127.0.0.1:${port}"
  pid="$(python3 - "$REPO_ROOT" "$log_file" "$port" "$inspector_port" "$state_dir" "$base_url" <<'PY'
import os, subprocess, sys

repo_root, log_file, port, inspector_port, state_dir, base_url = sys.argv[1:7]
env = os.environ.copy()
env["CI"] = "true"
cmd = [
    "npx", "wrangler", "dev",
    "--ip", "127.0.0.1",
    "--port", port,
    "--inspector-port", inspector_port,
    "--persist-to", state_dir,
    "--show-interactive-dev-session", "false",
    "--infer-origin-from-routes", "false",
    "--var", "DEV_BYPASS_AUTH:true",
    "--var", f"APP_BASE_URL:{base_url}",
    "--var", "SETTINGS_ENCRYPTION_KEY:verify-only-local-encryption-key",
]
with open(log_file, "ab") as log:
    proc = subprocess.Popen(
        cmd,
        cwd=repo_root,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
print(proc.pid)
PY
)"

  pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ' || true)"
  if [[ -z "$pgid" ]]; then
    pgid="$pid"
  fi

  local build_rev
  build_rev="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"

  printf '%s\n' "$pid" > "$run_dir/server.pid"
  printf '%s\n' "$pgid" > "$run_dir/server.pgid"
  {
    printf 'RUN_ID=%q\n' "$run_id"
    printf 'BASE_URL=%q\n' "$base_url"
    printf 'PORT=%q\n' "$port"
    printf 'INSPECTOR_PORT=%q\n' "$inspector_port"
    printf 'PID=%q\n' "$pid"
    printf 'PGID=%q\n' "$pgid"
    printf 'STATE_DIR=%q\n' "$state_dir"
    printf 'EVIDENCE_DIR=%q\n' "$evidence_dir"
    printf 'BUILD_REV=%q\n' "$build_rev"
    printf 'REPO_ROOT=%q\n' "$REPO_ROOT"
  } > "$run_dir/run.env"

  local ready=0
  local i
  for ((i = 0; i < 60; i++)); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "ERROR: Server process $pid exited prematurely" >&2
      fail_start
    fi
    local health_json=""
    if health_json="$(curl -fsS --max-time 2 "$base_url/api/v1/health" 2>/dev/null)"; then
      if printf '%s' "$health_json" | json_check 'd.get("ok") is True' 2>/dev/null; then
        ready=1
        break
      fi
    fi
    sleep 0.5
  done

  if [[ "$ready" -ne 1 ]]; then
    echo "ERROR: Timed out waiting for $base_url/api/v1/health" >&2
    fail_start
  fi

  local root_html=""
  if ! root_html="$(curl -fsS --max-time 5 "$base_url/" 2>/dev/null)" || [[ "$root_html" != *"Agent PM Control Plane"* ]]; then
    echo "ERROR: $base_url/ did not return expected Agent PM Control Plane HTML" >&2
    fail_start
  fi

  printf 'RUN_ID=%s\n' "$run_id"
  printf 'BASE_URL=%s\n' "$base_url"
  printf 'PORT=%s\n' "$port"
  printf 'INSPECTOR_PORT=%s\n' "$inspector_port"
  printf 'PID=%s\n' "$pid"
  printf 'PGID=%s\n' "$pgid"
  printf 'STATE_DIR=%s\n' "$state_dir"
  printf 'EVIDENCE_DIR=%s\n' "$evidence_dir"
  printf 'BUILD_REV=%s\n' "$build_rev"
}

cmd_doctor() {
  [[ $# -eq 1 ]] || usage
  load_run_env "$1"

  local failed=0

  report_check() {
    local name="$1"
    local ok="$2"
    local detail="${3:-}"
    if [[ "$ok" -eq 1 ]]; then
      printf 'PASS: %s%s\n' "$name" "${detail:+ ($detail)}"
    else
      printf 'FAIL: %s%s\n' "$name" "${detail:+ ($detail)}"
      failed=1
    fi
  }

  if kill -0 "$PID" 2>/dev/null; then
    report_check "process alive" 1 "pid=$PID"
  else
    report_check "process alive" 0 "pid=$PID not running"
  fi

  local listen_pids=""
  listen_pids="$(list_port_listen_pids "$PORT")"
  local port_ok=0
  local matched_lpid=""
  local lpid lpgid lppid
  for lpid in $listen_pids; do
    lpgid="$(ps -o pgid= -p "$lpid" 2>/dev/null | tr -d ' ' || true)"
    lppid="$(ps -o ppid= -p "$lpid" 2>/dev/null | tr -d ' ' || true)"
    if [[ "$lpgid" == "$PGID" || "$lpid" == "$PID" || "$lppid" == "$PID" ]]; then
      port_ok=1
      matched_lpid="$lpid"
      break
    fi
  done
  if [[ "$port_ok" -eq 1 ]]; then
    report_check "port ownership" 1 "port=$PORT pid=$matched_lpid pgid=$PGID"
  else
    report_check "port ownership" 0 "port=$PORT not owned by pid=$PID/pgid=$PGID"
  fi

  local health_json=""
  if health_json="$(curl -fsS --max-time 3 "$BASE_URL/api/v1/health" 2>/dev/null)" &&
     printf '%s' "$health_json" | json_check 'd.get("ok") is True and d.get("service") == "agent-pm-control-plane" and isinstance(d.get("version"), str) and d.get("version").startswith("v")' 2>/dev/null; then
    report_check "health endpoint" 1 "$BASE_URL/api/v1/health"
  else
    report_check "health endpoint" 0 "$BASE_URL/api/v1/health"
  fi

  local config_json=""
  if config_json="$(curl -fsS --max-time 3 "$BASE_URL/api/v1/config" 2>/dev/null)" &&
     printf '%s' "$config_json" | json_check 'd.get("devMode") is True and isinstance(d.get("version"), str) and d.get("version").startswith("v")' 2>/dev/null; then
    report_check "config devMode" 1 "$BASE_URL/api/v1/config"
  else
    report_check "config devMode" 0 "$BASE_URL/api/v1/config"
  fi

  local me_json=""
  if me_json="$(curl -fsS --max-time 3 "$BASE_URL/api/v1/me" 2>/dev/null)" &&
     printf '%s' "$me_json" | json_check 'd.get("devBypassAuth") is True and (d.get("actor") or {}).get("role") == "human"' 2>/dev/null; then
    report_check "me auth bypass" 1 "$BASE_URL/api/v1/me"
  else
    report_check "me auth bypass" 0 "$BASE_URL/api/v1/me"
  fi

  local root_resp=""
  local root_code=""
  local root_body=""
  root_resp="$(curl -sS --max-time 3 -w $'\n%{http_code}' "$BASE_URL/" 2>/dev/null || true)"
  root_code="${root_resp##*$'\n'}"
  root_body="${root_resp%$'\n'*}"
  if [[ "$root_code" == "200" && "$root_body" == *"Agent PM Control Plane"* ]]; then
    report_check "web root html" 1 "http=$root_code"
  else
    report_check "web root html" 0 "http=${root_code:-err}"
  fi

  local current_rev=""
  current_rev="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  if [[ "$BUILD_REV" == "$current_rev" ]]; then
    report_check "build revision" 1 "$BUILD_REV"
  else
    report_check "build revision" 0 "started=$BUILD_REV current=$current_rev"
  fi

  exit "$failed"
}

cmd_seed() {
  [[ $# -eq 1 ]] || usage
  load_run_env "$1"
  curl -fsS -X POST "$BASE_URL/api/v1/dev/seed"
  printf '\n'
}

cmd_stop() {
  [[ $# -eq 1 ]] || usage
  load_run_env "$1"

  terminate_pgid "$PGID" "$PID"

  local remaining=""
  remaining="$(list_port_listen_pids "$PORT")"
  if [[ -n "$remaining" ]]; then
    die "Port $PORT is still bound after stop: $remaining"
  fi

  rm -rf "$RUN_BASE/$RUN_ID"
  printf 'Stopped run %s and removed %s\n' "$RUN_ID" "$RUN_BASE/$RUN_ID"
  printf 'EVIDENCE_DIR=%s\n' "$EVIDENCE_DIR"
}

main() {
  local subcmd="${1:-}"
  if [[ -z "$subcmd" ]]; then
    usage
  fi
  shift

  case "$subcmd" in
    start) cmd_start "$@" ;;
    doctor) cmd_doctor "$@" ;;
    seed) cmd_seed "$@" ;;
    stop) cmd_stop "$@" ;;
    *) usage ;;
  esac
}

main "$@"
