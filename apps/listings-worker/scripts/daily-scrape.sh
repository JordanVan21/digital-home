#!/bin/bash
# The daily 08:00 scrape (launchd runs this, see install.sh):
#   1. pnpm listings:once            Craigslist (traditional adapter)
#   2. claude -p --chrome "/scrape-listings zillow apartments_com"
#      Zillow and Apartments.com through the executive's own Chrome (Claude in Chrome).
#      The skill only writes inbox files; it cannot run the worker.
#   3. This script ingests each inbox file (--complete only if its .meta.json says so)
#      and records a `skipped` run for any source with no file, a failed ingest, or a
#      challenge. A source is never silent.
#   daily-scrape.sh --ingest-only    step 3 alone (after an interactive /scrape-listings)
# Exit code is non-zero if anything failed.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || (cd "$HERE/../../.." && pwd))"
cd "$REPO"

INGEST_ONLY=0
[ "${1:-}" = "--ingest-only" ] && INGEST_ONLY=1

SOURCES=(zillow apartments_com)
CLAUDE_TIMEOUT_SECS="${CLAUDE_TIMEOUT_SECS:-5400}" # 90 min
CLAUDE_KILL_GRACE_SECS="${CLAUDE_KILL_GRACE_SECS:-30}"
TODAY="$(TZ=America/Los_Angeles date +%F)"
INBOX="$REPO/apps/listings-worker/inbox"

# Least privilege for the nested run: browser read/navigate tools (no JavaScript), the
# exact active-searches command, and reads/writes under the inbox only. Page text is
# untrusted, so nothing else (no .env, no other files, no shell, no ingest) is reachable.
ALLOWED_TOOLS=(
  "mcp__claude-in-chrome__tabs_context_mcp"
  "mcp__claude-in-chrome__tabs_create_mcp"
  "mcp__claude-in-chrome__tabs_close_mcp"
  "mcp__claude-in-chrome__navigate"
  "mcp__claude-in-chrome__computer"
  "mcp__claude-in-chrome__read_page"
  "mcp__claude-in-chrome__find"
  "mcp__claude-in-chrome__form_input"
  "mcp__claude-in-chrome__get_page_text"
  "Bash(pnpm --filter @house/listings-worker exec tsx scripts/active-searches.ts)"
  "Write(/$INBOX/**)"
  "Read(/$INBOX/**)"
)
DISALLOWED_TOOLS=(
  "mcp__claude-in-chrome__javascript_tool"
  "Read(.env*)"
  "Read(**/.env*)"
  "Bash(cat:*)"
)

stamp() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }
started=$(date +%s)
failed=0
claude_rc=0
out="$(mktemp -t daily-scrape-claude.XXXXXX)"
trap 'rm -f "$out"' EXIT

stamp "daily-scrape start$([ "$INGEST_ONLY" = 1 ] && echo " --ingest-only" || true)"

if [ "$INGEST_ONLY" = 0 ]; then
  # 1. Craigslist. A failure is recorded by the worker itself; carry on to Chrome.
  if pnpm listings:once; then :; else
    stamp "listings:once failed (exit $?); continuing with Chrome sources"
    failed=1
  fi

  # 2. Zillow and Apartments.com through Chrome. claude runs as the leader of its own
  #    process group so the timeout can TERM, then KILL, it and everything it started.
  mkdir -p "$INBOX"
  perl -e 'setpgrp(0, 0); exec @ARGV or die "exec: $!"' -- \
    claude -p --chrome \
    --allowedTools "${ALLOWED_TOOLS[@]}" \
    --disallowedTools "${DISALLOWED_TOOLS[@]}" \
    -- "/scrape-listings ${SOURCES[*]}" >"$out" 2>&1 &
  claude_pid=$!
  (
    sleep "$CLAUDE_TIMEOUT_SECS"
    echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] claude timed out after ${CLAUDE_TIMEOUT_SECS}s; sending TERM"
    kill -TERM -- "-$claude_pid" 2>/dev/null || exit 0
    sleep "$CLAUDE_KILL_GRACE_SECS"
    kill -KILL -- "-$claude_pid" 2>/dev/null || true
  ) </dev/null &
  watchdog=$!
  wait "$claude_pid" || claude_rc=$?
  pkill -P "$watchdog" 2>/dev/null || true
  kill "$watchdog" 2>/dev/null || true
  wait "$watchdog" 2>/dev/null || true
  cat "$out"
  if [ "$claude_rc" -ne 0 ]; then
    stamp "claude exited $claude_rc (143/137 = stopped by the ${CLAUDE_TIMEOUT_SECS}s timeout)"
    failed=1
  fi
fi

skip() { # <source> <reason>
  stamp "$1: recording skip: $2"
  pnpm listings ingest --skip "$1" --reason "${2:0:500}" || failed=1
}

# 3. Ingest what the skill wrote; record a skip for anything else.
for src in "${SOURCES[@]}"; do
  file="$INBOX/$src-$TODAY.json"
  meta="$file.meta.json"
  marker="$INBOX/$src-$TODAY.skipped.txt"
  result="$(grep -E "^RESULT $src " "$out" 2>/dev/null | tail -n 1 || true)"

  if [ -f "$file" ]; then
    # Only a scrape that reached the last results page may mark unseen units stale.
    complete=""
    if [ -f "$meta" ] && node -e 'const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(m.complete === true ? 0 : 1)' "$meta" 2>/dev/null; then
      complete="--complete"
    fi
    ingest_rc=0
    ingest_err="$(mktemp -t daily-scrape-ingest.XXXXXX)"
    pnpm listings ingest "$file" --source "$src" $complete 2>"$ingest_err" || ingest_rc=$?
    cat "$ingest_err" >&2
    if [ "$ingest_rc" -ne 0 ]; then
      skip "$src" "ingest failed: exit $ingest_rc: $(grep -v '^[[:space:]]*$' "$ingest_err" | tail -n 1)"
      failed=1
    else
      stamp "$src: ingested ${file##*/} ${complete:-(partial: no stale marking)}"
    fi
    rm -f "$ingest_err"
  fi

  if [ -f "$marker" ]; then
    # A challenge or sign-in wall: recorded after any partial ingest, so today shows the skip.
    skip "$src" "$(head -c 500 "$marker")"
  elif [ ! -f "$file" ]; then
    detail="${result#RESULT "$src" }"
    [ -n "$result" ] || detail="claude exit $claude_rc, no inbox file for $TODAY"
    skip "$src" "Chrome or Claude unavailable: $detail"
    failed=1
  fi
done

stamp "daily-scrape end exit=$failed duration=$(( $(date +%s) - started ))s"
exit "$failed"
