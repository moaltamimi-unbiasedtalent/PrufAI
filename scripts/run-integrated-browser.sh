#!/usr/bin/env bash
set -euo pipefail

# This consumes synthetic attempts. Supply a fresh, dedicated PostgreSQL database;
# this runner never drops, truncates or resets any database.
: "${DATABASE_URL:?Set DATABASE_URL to a fresh isolated PostgreSQL/pgvector database}"
: "${PRUFAI_BROWSER_TOOL_DIR:?Install the documented pinned browser tool in a separate directory}"
if [[ "$DATABASE_URL" != postgresql+psycopg://* ]]; then
  echo "A real PostgreSQL DATABASE_URL is required." >&2
  exit 1
fi

REPOSITORY_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPOSITORY_ROOT"
# Every producer, including workers, service access logs and Playwright's
# list reporter, writes privately. Publish only a new, fixed-format summary.
upload_dir="${PRUFAI_E2E_ARTIFACT_DIR:-}"
INTEGRATED_API_PID=""
INTEGRATED_WEB_PID=""
INTEGRATED_BROWSER_PID=""
phase=preflight
private_dir=""
evidence_run=""
cleanup() {
  local status=$? summary
  trap '' INT TERM
  for process_id in "$INTEGRATED_BROWSER_PID" "$INTEGRATED_API_PID" "$INTEGRATED_WEB_PID"; do
    if [[ -n "$process_id" ]]; then
      kill "$process_id" 2>/dev/null || true
      wait "$process_id" 2>/dev/null || true
    fi
  done
  if ! summary=$(node tests/browser/browser-evidence.cjs "$phase" "$status" "$private_dir/reporter.log" "$evidence_run"); then
    summary="BROWSER_EVIDENCE = FAIL"
    if [[ "$status" == 0 ]]; then status=1; fi
  fi
  if [[ -n "$private_dir" ]] && ! rm -rf -- "$private_dir"; then
    summary="BROWSER_CLEANUP = FAIL"
    if [[ "$status" == 0 ]]; then status=1; fi
  fi
  printf '%s\n' "$summary" >&3
  if [[ "$status" != 0 && -n "$upload_dir" ]]; then
    # EXIT traps cannot rely on errexit or noclobber to refuse unsafe paths.
    if ! python3 -I -S scripts/stage-browser-summary.py "$upload_dir" <<<"$summary"; then
      exit "$status"
    fi
  fi
  exit "$status"
}
exec 3>&1
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
private_dir="$(mktemp -d /tmp/prufai-browser-enrollment.XXXXXXXX)"
exec >"$private_dir/launcher.log" 2>&1
export PRUFAI_E2E_ARTIFACT_DIR="$private_dir"
export PRUFAI_E2E_ENROLLMENT_CAPTURE="$private_dir/messages.jsonl"
export PRUFAI_E2E_API_RESTART_DIR="$private_dir/restart"
mkdir "$PRUFAI_E2E_API_RESTART_DIR"
# Playwright 1.56 also snapshots the DOM when traces and screenshots are off.
export PLAYWRIGHT_NO_COPY_PROMPT=1

export PYTHONPATH="$REPOSITORY_ROOT/services/api"
python3 -c 'import os; from app.evaluation.disposable import assert_disposable_database; assert_disposable_database(os.environ["DATABASE_URL"])'
# Only this guarded disposable target can resolve an isolated successor.
export NONPRODUCTION_PROMPT_VALIDATION_ENABLED=1
export NONPRODUCTION_PROMPT_VALIDATION_DATABASE="${PRUFAI_DISPOSABLE_DATABASE:?Set the exact owned browser database}"
export ENVIRONMENT=development PRUFAI_DEMO_ENABLED=1
export V1_PILOT_PROFILE=DISABLED
# Explicit synthetic technical execution only. Production refuses this adapter;
# neither an external provider, authentic speech recognition, nor authentic
# Writing or Speaking assessment quality is asserted.
export SPEECH_TRANSCRIPTION_TEST_ADAPTER_ENABLED=1
export WRITING_TEST_ADAPTER_ENABLED=1
export SPEAKING_TEST_ADAPTER_ENABLED=1
export KNOWLEDGE_EMBEDDING_BACKEND=deterministic
export KNOWLEDGE_RERANKER_BACKEND=deterministic
export AUTH_RATE_LIMIT_BACKEND=redis
unset REDIS_URL
: "${PRUFAI_E2E_POSTGRES_CONTAINER_ID:?Set the owned disposable browser PostgreSQL container ID}"
# Recorded evidence acceptance must use durable private storage. This preflight
# never replaces a configured bucket or falls back to the standards memory mode.
: "${OBJECT_STORAGE_ENDPOINT:?Set the real private MinIO/S3 endpoint}"
: "${OBJECT_STORAGE_BUCKET:?Set the real private bucket}"
: "${OBJECT_STORAGE_ACCESS_KEY:?Set development storage credentials}"
: "${OBJECT_STORAGE_SECRET_KEY:?Set development storage credentials}"
export OBJECT_STORAGE_BACKEND=s3
python3 scripts/browser-postgres-outage.py verify
# Pin both empty, run-owned services before seeding. Only the launcher holds
# the pair identity. Workers can request the project boundary, never a URL.
redis_pin=$(python3 scripts/browser_redis.py pin "")
python3 - <<'PYTHON'
import os
from urllib.parse import urlsplit

target = urlsplit(os.environ["OBJECT_STORAGE_ENDPOINT"])
if target.scheme not in {"http", "https"} or target.hostname not in {"127.0.0.1", "localhost"}:
    raise SystemExit("OBJECT_STORAGE_ENDPOINT must identify the disposable local browser service.")
PYTHON
python3 scripts/initialize-audio-storage.py
export PRUFAI_E2E_ALLOW_DEMO=1
export PRUFAI_E2E_AUDIO_FAILURES=1
export NODE_PATH="$PRUFAI_BROWSER_TOOL_DIR/node_modules"
INTEGRATED_API_PORT="${PRUFAI_E2E_API_PORT:-8010}"
INTEGRATED_WEB_PORT="${PRUFAI_E2E_WEB_PORT:-3010}"
# Refuse an occupied target before touching even the isolated database. A 200
# from an older demo must never be accepted as this runner's startup evidence.
python3 - "$INTEGRATED_API_PORT" "$INTEGRATED_WEB_PORT" <<'PY'
import socket
import sys

values = sys.argv[1:]
if any(not value.isascii() or not value.isdigit() for value in values):
    raise SystemExit("Browser acceptance ports must be decimal integers.")
ports = [int(value) for value in values]
if any(not 1024 <= port <= 65535 for port in ports) or len(set(ports)) != 2:
    raise SystemExit("Browser acceptance ports must be distinct values from 1024 through 65535.")
probes = []
try:
    for port in ports:
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        probes.append(probe)
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(("127.0.0.1", port))
        except OSError as error:
            raise SystemExit(f"Port {port} is unavailable; no services or database were changed.") from error
finally:
    for probe in probes:
        probe.close()
PY
export PRUFAI_API_BASE_URL="http://127.0.0.1:$INTEGRATED_API_PORT"
export PRUFAI_E2E_BASE_URL="http://127.0.0.1:$INTEGRATED_WEB_PORT"

phase=fixtures
python3 scripts/migrate-evaluation-disposable.py
python3 -m app.scripts.seed_demo
export PRUFAI_E2E_REFERENCE_MANIFEST="$PRUFAI_E2E_ARTIFACT_DIR/evaluation-reference.json"
python3 scripts/seed-evaluation-browser.py
export PRIVACY_TEST_DISCOVERY_ENABLED=1
export PRUFAI_E2E_PRIVACY_MANIFEST="$PRUFAI_E2E_ARTIFACT_DIR/privacy-case.json"
python3 scripts/seed-privacy-browser.py
# Next.js records rewrites at build time. Build with this runner's exact API
# target so a prior build cannot silently proxy to another local environment.
phase=build
npm run build --prefix apps/web >"$private_dir/build.log" 2>&1
phase=api_startup

# The test-only launcher permits scoped negative fault injection for recovery
# acceptance; production still starts app.main directly and has no fault path.
# One source per fixture. API restarts retain the selected Redis instance.
# The capacity and window stay unchanged, including across worker replacement.
redis_phase=initial
start_api() {
  local redis_port
  redis_port=$(python3 scripts/browser_redis.py "$redis_phase" "$redis_pin")
  [[ "$redis_port" =~ ^[0-9]+$ ]]
  REDIS_URL="redis://127.0.0.1:$redis_port/0" \
  V1_PILOT_PROFILE="${1:-DISABLED}" AUTH_RATE_LIMIT_REFRESH_ATTEMPTS=120 AUTH_ENROLLMENT_DELIVERY_MODE=TEST_ONLY python3 scripts/browser_api.py --port "$INTEGRATED_API_PORT" >>"$PRUFAI_E2E_ARTIFACT_DIR/api.log" 2>&1 &
  INTEGRATED_API_PID=$!
}
start_api
redis_phase=regression
(
  cd apps/web
  exec npm run start -- --hostname 127.0.0.1 --port "$INTEGRATED_WEB_PORT"
) >"$PRUFAI_E2E_ARTIFACT_DIR/web.log" 2>&1 &
INTEGRATED_WEB_PID=$!

wait_ready() {
  local endpoint="$1"
  local process_id="$2"
  for _ in $(seq 1 30); do
    if ! kill -0 "$process_id" 2>/dev/null; then
      return 1
    fi
    if curl --fail --silent --connect-timeout 1 --max-time 1 "$endpoint" >/dev/null; then
      if kill -0 "$process_id" 2>/dev/null; then
        return 0
      fi
      return 1
    fi
    sleep 1
  done
  return 1
}
wait_ready "$PRUFAI_API_BASE_URL/health" "$INTEGRATED_API_PID"
phase=web_startup
wait_ready "$PRUFAI_E2E_BASE_URL/login" "$INTEGRATED_WEB_PID"

acknowledge_restart() {
  printf '%s\n' "$1" >"$PRUFAI_E2E_API_RESTART_DIR/complete.tmp"
  rm -- "$PRUFAI_E2E_API_RESTART_DIR/request"
  mv -- "$PRUFAI_E2E_API_RESTART_DIR/complete.tmp" "$PRUFAI_E2E_API_RESTART_DIR/complete"
}

phase=journeys
evidence_run=$(node -p 'require("node:crypto").randomUUID()')
# Raw Playwright/Node debug streams can run before enrollment can sanitize errors.
env -u DEBUG -u DEBUG_FILE -u PWDEBUG -u NODE_DEBUG -u NODE_DEBUG_NATIVE \
  -u PRUFAI_REDIS_REGRESSION_ID -u PRUFAI_REDIS_PRACTICE_ID \
  PRUFAI_BROWSER_EVIDENCE_RUN="$evidence_run" \
  node "$PRUFAI_BROWSER_TOOL_DIR/node_modules/@playwright/test/cli.js" test --config tests/browser/playwright.config.cjs >"$private_dir/reporter.log" 2>&1 &
INTEGRATED_BROWSER_PID=$!
while kill -0 "$INTEGRATED_BROWSER_PID" 2>/dev/null; do
  if [[ -f "$PRUFAI_E2E_API_RESTART_DIR/request" && ! -e "$PRUFAI_E2E_API_RESTART_DIR/complete" ]]; then
    # The request contains no target PID, command, database, or network input.
    # Restart only the API child launched by this guarded runner.
    [[ ! -L "$PRUFAI_E2E_API_RESTART_DIR/request" ]]
    request=$(cat "$PRUFAI_E2E_API_RESTART_DIR/request")
    pilot_profile=DISABLED
    case "$request" in
      PRACTICE_GROUP)
        # One-way transition. Worker replacement and enrollment setup must
        # never clear a live budget or return to the regression fixture.
        if [[ "$redis_phase" == practice ]]; then
          python3 scripts/browser_redis.py practice "$redis_pin" >/dev/null
          wait_ready "$PRUFAI_API_BASE_URL/ready" "$INTEGRATED_API_PID"
          acknowledge_restart ready
          continue
        fi
        redis_phase=enter ;;
      BERLIN_LID_SYNTHETIC|BERLIN_LID_LOCKED) pilot_profile="$request" ;;
      DISABLED|"") ;; # Empty request is the existing held-outage handshake.
      *) exit 1 ;;
    esac
    old_api_pid="$INTEGRATED_API_PID"
    kill "$old_api_pid"
    wait "$old_api_pid" || true
    INTEGRATED_API_PID=""
    if [[ -f "$PRUFAI_E2E_API_RESTART_DIR/hold" ]]; then
      touch "$PRUFAI_E2E_API_RESTART_DIR/paused"
      # Bound the outage even if the browser assertion fails or times out.
      for _ in $(seq 1 150); do
        [[ ! -f "$PRUFAI_E2E_API_RESTART_DIR/resume" ]] || break
        kill -0 "$INTEGRATED_BROWSER_PID" 2>/dev/null || break
        sleep 0.2
      done
      rm -f -- "$PRUFAI_E2E_API_RESTART_DIR/"{hold,paused,resume}
    fi
    start_api "$pilot_profile"
    [[ "$INTEGRATED_API_PID" != "$old_api_pid" ]]
    wait_ready "$PRUFAI_API_BASE_URL/health" "$INTEGRATED_API_PID"
    if [[ "$redis_phase" == enter ]]; then
      wait_ready "$PRUFAI_API_BASE_URL/ready" "$INTEGRATED_API_PID"
      redis_phase=practice
      acknowledge_restart ready
    else
      acknowledge_restart "$old_api_pid $INTEGRATED_API_PID"
    fi
  fi
  sleep 0.2
done
wait "$INTEGRATED_BROWSER_PID"
