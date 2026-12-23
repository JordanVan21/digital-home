#!/bin/bash
# The daily 08:00 scrape (launchd runs this from the repo root, see install.sh):
#   1. pnpm listings:once            Craigslist (traditional adapter)
#   2. claude -p --chrome "/scrape-listings zillow apartments_com"
#      Zillow and Apartments.com through the executive's own Chrome (Claude in Chrome).
# A source that Chrome/Claude could not cover gets a recorded `skipped` run, never silence.
# Exit code is non-zero if anything failed.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$REPO"

SOURCES=(zillow apartments_com)
CLAUDE_TIMEOUT_SECS="${CLAUDE_TIMEOUT_SECS:-5400}" # 90 min
TODAY="$(TZ=America/Los_Angeles date +%F)"
INBOX="apps/listings-worker/inbox"

# Narrow tool list: browser tools, ingest/active-searches commands, inbox writes, reads.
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
  "mcp__claude-in-chrome__javascript_tool"
  "Bash(pnpm listings ingest:*)"
  "Bash(pnpm --filter @house/listings-worker exec tsx scripts/active-searches.ts)"
  "Write(apps/listings-worker/inbox/**)"
  "Read"
)

stamp() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }
started=$(date +%s)
failed=0

stamp "daily-scrape start"

# 1. Craigslist. A failure is recorded by the worker itself; carry on to Chrome.
if pnpm listings:once; then :; else
  stamp "listings:once failed (exit $?); continuing with Chrome sources"
  failed=1
fi

# 2. Zillow and Apartments.com through Chrome, with a hard timeout.
mkdir -p "$INBOX"
out="$(mktemp -t daily-scrape-claude)"
claude_rc=0
claude -p --chrome --allowedTools "${ALLOWED_TOOLS[@]}" \
  -- "/scrape-listings ${SOURCES[*]}" >"$out" 2>&1 &
claude_pid=$!
( sleep "$CLAUDE_TIMEOUT_SECS" && kill "$claude_pid" 2>/dev/null ) &
watchdog=$!
wait "$claude_pid" || claude_rc=$?
kill "$watchdog" 2>/dev/null || true
wait "$watchdog" 2>/dev/null || true
cat "$out"
if [ "$claude_rc" -ne 0 ]; then
  stamp "claude exited $claude_rc (143 = killed after ${CLAUDE_TIMEOUT_SECS}s)"
  failed=1
fi

# 3. Any source with neither today's inbox file nor a recorded skip gets a skip now.
#    The skill ends with "RESULT <source> ok|skipped|failed ..." lines.
for src in "${SOURCES[@]}"; do
  result="$(grep -E "^RESULT $src " "$out" | tail -n 1 || true)"
  if [ -f "$INBOX/$src-$TODAY.skipped.txt" ]; then
    stamp "$src: skipped by the skill ($(head -n 1 "$INBOX/$src-$TODAY.skipped.txt"))"
  elif [ ! -f "$INBOX/$src-$TODAY.json" ] ||
       { [ "$claude_rc" -ne 0 ] && [[ "$result" != "RESULT $src ok"* ]]; }; then
    detail="${result#RESULT "$src" }"
    [ -n "$result" ] || detail="claude exit $claude_rc, no inbox file for $TODAY"
    reason="Chrome or Claude unavailable: ${detail:0:300}"
    stamp "$src: recording skip: $reason"
    pnpm listings ingest --skip "$src" --reason "$reason" || failed=1
    failed=1
  elif [[ "$result" == "RESULT $src failed"* ]]; then
    stamp "$src: $result"
    failed=1
  else
    stamp "$src: ${result:-inbox file present, no RESULT line}"
  fi
done
rm -f "$out"

stamp "daily-scrape end exit=$failed duration=$(( $(date +%s) - started ))s"
exit "$failed"
