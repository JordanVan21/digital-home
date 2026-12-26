#!/bin/bash
# The daily 08:00 scrape (launchd runs this, see install.sh):
#   1. pnpm listings:once            Craigslist (traditional adapter), every day
#   2. Only on CHROME_SCRAPE_DAYS (Pacific weekdays, default Mon,Thu; AGE-42), or with
#      --chrome-now: claude -p --chrome with the scrape-listings skill as the prompt: Zillow and
#      Apartments.com through the executive's own Chrome (Claude in Chrome), sandboxed
#      (see below). The skill only writes inbox files; it cannot run the worker.
#   3. This script ingests each inbox file (--complete only if its .meta.json says so)
#      and records a `skipped` run for any source with no file, a failed ingest, or a
#      challenge. A source is never silent. A source's gallery file (AGE-58: full photo
#      galleries of listings that have none, read by a fixed snippet) is ingested with
#      --gallery after it: photos only, never a run row, never stale marking.
#      On other days steps 2 and 3 are left out: nothing is recorded for those sources.
#   4. pnpm listings embed --limit 400 --deadline-minutes 150: vibe-search photo and ad-text vectors for units
#      that miss them (AGE-50), every run, at most 400 units. Only on AC power; a failure
#      is logged and never fails the scrape.
#   5. pnpm listings tag-photos: Codex photo tags for vibe search (AGE-51) on the executive's
#      ChatGPT plan, stopping once half the 5-hour window is used or the weekly one rose
#      7 points. Only on AC power; a failure (limit, no login) is logged and never fails the scrape.
#   6. pnpm listings places-match --limit 200: Google place ids for new apartment units
#      (AGE-47), every run, at most 200 units searched (retries aside).
#   daily-scrape.sh --ingest-only    steps 3 to 6 alone (after an interactive /scrape-listings)
#   daily-scrape.sh --chrome-now     every step, whatever the day (a manual run)
# Exit code is non-zero if anything failed (2 for an unknown argument).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"

# Keep the Mac awake for the whole run: re-run this script once under `caffeinate -i -s`
# (no idle sleep; no system sleep while on AC power). A closed lid on battery still
# sleeps. caffeinate is macOS-only, so elsewhere the script runs as is.
CAFFEINATE="${CAFFEINATE:-caffeinate}"
if [ -z "${DAILY_SCRAPE_AWAKE:-}" ]; then
  export DAILY_SCRAPE_AWAKE=1
  if command -v "$CAFFEINATE" >/dev/null 2>&1; then
    exec "$CAFFEINATE" -i -s /bin/bash "$HERE/${0##*/}" "$@"
  fi
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] caffeinate not found; the Mac may sleep during this run"
fi

INGEST_ONLY=0
CHROME_NOW=0
for arg in "$@"; do
  case "$arg" in
    --ingest-only) INGEST_ONLY=1 ;;
    --chrome-now) CHROME_NOW=1 ;;
    *) echo "usage: daily-scrape.sh [--ingest-only] [--chrome-now]" >&2; exit 2 ;;
  esac
done

REPO="$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || (cd "$HERE/../../.." && pwd))"
cd "$REPO"

SOURCES=(zillow apartments_com)
CLAUDE_TIMEOUT_SECS="${CLAUDE_TIMEOUT_SECS:-5400}" # 90 min
CLAUDE_KILL_GRACE_SECS="${CLAUDE_KILL_GRACE_SECS:-30}"
TODAY="$(TZ=America/Los_Angeles date +%F)"
INBOX="$REPO/apps/listings-worker/inbox"

# The nested run is sandboxed (page text is untrusted and may try to prompt-inject it):
# - cwd is the inbox, so the auto-allowed file tools see nothing else in the repo;
# - the script reads the plan itself and passes it in the prompt, so no Bash at all;
# - only the browser read/navigate tools plus Read/Edit under the inbox (an Edit rule
#   covers every file-editing tool, Write included; a Write(...) rule is ignored);
# - a PreToolUse hook (chrome-url-guard.mjs, via --settings) limits navigate and new
#   tabs to https://(www.)zillow.com and https://(www.)apartments.com, and lets the
#   JavaScript tool run only a reviewed snippet from chrome-snippets/, byte for byte (AGE-58).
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
  "Read(/$INBOX/**)"
  "Edit(/$INBOX/**)"
)
DISALLOWED_TOOLS=(
  "Bash"
  "mcp__claude-in-chrome__browser_batch"
  "mcp__claude-in-chrome__file_upload"
  "mcp__claude-in-chrome__shortcuts_execute"
  "mcp__claude-in-chrome__select_browser"
  "mcp__claude-in-chrome__switch_browser"
  "Read(.env*)"
  "Read(**/.env*)"
)
URL_GUARD_TOOLS="mcp__claude-in-chrome__navigate|mcp__claude-in-chrome__tabs_create_mcp|mcp__claude-in-chrome__browser_batch|mcp__claude-in-chrome__javascript_tool"
# The snippet the gallery phase runs (the plan carries its text); the self-test runs it.
GALLERY_SNIPPET="$HERE/chrome-snippets/gallery-photos.js"

stamp() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }

# Zillow and Apartments.com cost Claude subscription usage, so they run only on these
# Pacific weekdays (comma or space separated, matched by their first three letters).
CHROME_SCRAPE_DAYS="${CHROME_SCRAPE_DAYS:-Mon,Thu}"
WEEKDAY="$(LC_ALL=C TZ=America/Los_Angeles date +%a)"
chrome_scheduled_today() {
  local day key want days=()
  want="$(printf '%s' "$WEEKDAY" | tr '[:upper:]' '[:lower:]')"
  IFS=', ' read -r -a days <<<"$CHROME_SCRAPE_DAYS"
  for day in ${days[@]+"${days[@]}"}; do
    [ -n "$day" ] || continue
    key="$(printf '%s' "${day:0:3}" | tr '[:upper:]' '[:lower:]')"
    case "$key" in
      mon | tue | wed | thu | fri | sat | sun) [ "$key" = "$want" ] && return 0 ;;
      *) stamp "CHROME_SCRAPE_DAYS: ignoring unknown day \"$day\"" ;;
    esac
  done
  return 1
}
started=$(date +%s)
failed=0
claude_rc=0
claude_pid=""
watchdog=""
out="$(mktemp -t daily-scrape-claude.XXXXXX)"
settings="$(mktemp -t daily-scrape-settings.XXXXXX)"
timed_out="$(mktemp -u -t daily-scrape-timeout.XXXXXX)"
trap 'rm -f "$out" "$settings" "$timed_out"' EXIT
no_searches=0
guard_failed=0

# TERM claude's process group, then KILL whatever is still in it after the grace period,
# even if the claude process itself has already exited. Used by the timeout watchdog and
# by the TERM/INT trap below.
stop_claude_group() {
  kill -TERM -- "-$claude_pid" 2>/dev/null || return 0
  local i=0
  while [ "$i" -lt "$CLAUDE_KILL_GRACE_SECS" ]; do
    kill -0 -- "-$claude_pid" 2>/dev/null || return 0
    sleep 1
    i=$((i + 1))
  done
  stamp "process group still alive after ${CLAUDE_KILL_GRACE_SECS}s; sending KILL"
  kill -KILL -- "-$claude_pid" 2>/dev/null || true
}

# claude leads its own process group, so a TERM or INT to this script (launchctl bootout,
# Ctrl-C) never reaches it: stop the watchdog and the group here, then exit non-zero.
on_signal() { # <signal name> <exit code>
  trap '' TERM INT
  stamp "daily-scrape got SIG$1; stopping"
  if [ -n "$watchdog" ]; then
    pkill -P "$watchdog" 2>/dev/null || true
    kill "$watchdog" 2>/dev/null || true
  fi
  if [ -n "$claude_pid" ]; then stop_claude_group; fi
  stamp "daily-scrape end exit=$2 (SIG$1) duration=$(( $(date +%s) - started ))s"
  exit "$2"
}
trap 'on_signal TERM 143' TERM
trap 'on_signal INT 130' INT

stamp "daily-scrape start$([ "$INGEST_ONLY" = 1 ] && echo " --ingest-only" || true)$([ "$CHROME_NOW" = 1 ] && echo " --chrome-now" || true)"

chrome_step=1
if [ "$INGEST_ONLY" = 0 ] && [ "$CHROME_NOW" = 0 ] && ! chrome_scheduled_today; then
  chrome_step=0
fi

if [ "$INGEST_ONLY" = 0 ]; then
  # 1. Craigslist. A failure is recorded by the worker itself; carry on to Chrome.
  if pnpm listings:once; then :; else
    stamp "listings:once failed (exit $?); continuing with Chrome sources"
    failed=1
  fi
fi

if [ "$chrome_step" = 0 ]; then
  # No skip rows on other days, so the run summary shows no daily "skipped" noise.
  stamp "chrome step not scheduled today ($WEEKDAY; CHROME_SCRAPE_DAYS=$CHROME_SCRAPE_DAYS); run with --chrome-now to force it"
  SOURCES=()
elif [ "$INGEST_ONLY" = 0 ]; then
  # 2. Zillow and Apartments.com through Chrome.
  mkdir -p "$INBOX"
  # Today's files from an earlier run (a manual /scrape-listings, a retry) must not mix
  # with this run's: an old complete:true meta beside this run's partial cards would be
  # ingested --complete and mark unseen units stale. Move them aside, never delete them.
  # (--ingest-only skips this: it ingests what is there.)
  moved_at="$(date -u +%Y%m%dT%H%M%SZ)"
  for src in "${SOURCES[@]}"; do
    for f in "$INBOX/$src-$TODAY.json" "$INBOX/$src-$TODAY.json.meta.json" \
             "$INBOX/$src-$TODAY.skipped.txt" "$INBOX/$src-$TODAY"*.recorded \
             "$INBOX/$src-gallery-$TODAY.json" "$INBOX/$src-gallery-$TODAY.skipped.txt" \
             "$INBOX/$src-gallery-$TODAY"*.recorded; do
      [ -e "$f" ] || continue
      mkdir -p "$INBOX/previous"
      dest="$INBOX/previous/${f##*/}.$moved_at"
      [ -e "$dest" ] && dest="$dest.$$"
      mv "$f" "$dest"
      stamp "$src: moved an earlier run's ${f##*/} to previous/${dest##*/}"
    done
  done
  plan_rc=0
  plan_err="$(mktemp -t daily-scrape-plan.XXXXXX)"
  plan="$(pnpm --filter @house/listings-worker exec tsx scripts/active-searches.ts 2>"$plan_err")" || plan_rc=$?
  searches="$(printf '%s' "$plan" | node -e 'let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => console.log(JSON.parse(s).searches.length))' 2>/dev/null || true)"
  if [ "$plan_rc" -ne 0 ] || [ -z "$searches" ]; then
    stamp "could not read the active searches (exit $plan_rc): $(tail -n 1 "$plan_err")"
    claude_rc=1
    failed=1
    printf 'RESULT %s failed could not read the active searches\n' "${SOURCES[@]}" >"$out"
  fi
  rm -f "$plan_err"
  if [ "$plan_rc" -ne 0 ] || [ -z "$searches" ]; then :
  elif [ "$searches" = 0 ]; then
    stamp "no active searches; skipping Chrome sources"
    no_searches=1
  else
    # The skill file is the source of truth; pass its body (no frontmatter) as the prompt.
    skill="$(awk 'n >= 2 { if (NF || body) { body = 1; print }; next } /^---$/ { n++ }' "$REPO/.claude/skills/scrape-listings/SKILL.md")"
    prompt="${skill//\$ARGUMENTS/${SOURCES[*]}}

SCRAPE PLAN (read by the daily script; use it and run nothing):
$plan"
    # Hook settings: the guard runs as `"<node>" "<guard>"` (paths double-quoted for the shell).
    node -e 'const [node, guard, matcher] = process.argv.slice(1); const command = [node, guard].map((p) => JSON.stringify(p)).join(" "); console.log(JSON.stringify({ hooks: { PreToolUse: [{ matcher, hooks: [{ type: "command", command }] }] } }, null, 2))' \
      "$(command -v node)" "$HERE/chrome-url-guard.mjs" "$URL_GUARD_TOOLS" >"$settings" || true

    # Fail closed: a hook that errors (guard or node missing) would let calls through, so
    # run the exact wired command before starting: a file: URL (must be denied), zillow
    # (must pass), the gallery snippet exactly (must pass), the snippet with one character
    # changed and arbitrary JavaScript (both must be denied; AGE-58).
    hook_cmd="$(node -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(s.hooks.PreToolUse[0].hooks[0].command)' "$settings" 2>/dev/null || true)"
    guard_verdict() { # <hook input JSON> -> deny | allow | error
      local o rc=0
      o="$(printf '%s' "$1" | /bin/bash -c "$hook_cmd" 2>/dev/null)" || rc=$?
      if [ "$rc" -eq 2 ] || printf '%s' "$o" | grep -q '"permissionDecision":"deny"'; then echo deny
      elif [ "$rc" -eq 0 ] && [ -z "$o" ]; then echo allow
      else echo error; fi
    }
    navigate_input() { # <url>
      printf '{"hook_event_name":"PreToolUse","tool_name":"mcp__claude-in-chrome__navigate","tool_input":{"url":"%s","tabId":1}}' "$1"
    }
    script_input() { # exact | changed | other -> a JavaScript tool call (empty if the snippet is unreadable)
      node -e 'const [file, mode] = process.argv.slice(1); let t = require("fs").readFileSync(file, "utf8"); const i = Math.floor(t.length / 2); if (mode === "changed") t = t.slice(0, i) + (t[i] === "x" ? "y" : "x") + t.slice(i + 1); if (mode === "other") t = "document.cookie"; console.log(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "mcp__claude-in-chrome__javascript_tool", tool_input: { action: "javascript_exec", text: t, tabId: 1 } }))' "$GALLERY_SNIPPET" "$1" 2>/dev/null || true
    }
    if [ -z "$hook_cmd" ] ||
       [ "$(guard_verdict "$(navigate_input "file:///etc/passwd")")" != deny ] ||
       [ "$(guard_verdict "$(navigate_input "https://www.zillow.com/")")" != allow ] ||
       [ "$(guard_verdict "$(script_input exact)")" != allow ] ||
       [ "$(guard_verdict "$(script_input changed)")" != deny ] ||
       [ "$(guard_verdict "$(script_input other)")" != deny ]; then
      stamp "URL guard self-test failed (${hook_cmd:-no hook command}); not starting claude"
      guard_failed=1
      claude_rc=1
      failed=1
    else
      # claude leads its own process group so the timeout can TERM, then KILL, all of it.
      (
        cd "$INBOX"
        exec perl -e 'setpgrp(0, 0); exec @ARGV or die "exec: $!"' -- \
          claude -p --chrome \
          --settings "$settings" \
          --allowedTools "${ALLOWED_TOOLS[@]}" \
          --disallowedTools "${DISALLOWED_TOOLS[@]}" \
          -- "$prompt"
      ) >"$out" 2>&1 &
      claude_pid=$!
      (
        sleep "$CLAUDE_TIMEOUT_SECS"
        : >"$timed_out"
        stamp "claude timed out after ${CLAUDE_TIMEOUT_SECS}s; sending TERM to its process group"
        stop_claude_group
      ) </dev/null &
      watchdog=$!
      wait "$claude_pid" || claude_rc=$?
      if [ -e "$timed_out" ]; then
        wait "$watchdog" 2>/dev/null || true # let it finish the KILL escalation
      else
        pkill -P "$watchdog" 2>/dev/null || true
        kill "$watchdog" 2>/dev/null || true
        wait "$watchdog" 2>/dev/null || true
      fi
      cat "$out"
      if [ "$claude_rc" -ne 0 ]; then
        stamp "claude exited $claude_rc$([ -e "$timed_out" ] && echo " (stopped by the ${CLAUDE_TIMEOUT_SECS}s timeout)" || true)"
        failed=1
      fi
    fi
  fi
fi

skip() { # <source> <reason>
  stamp "$1: recording skip: $2"
  pnpm listings ingest --skip "$1" --reason "${2:0:500}" || failed=1
}

# 3. Ingest what the skill wrote; record a skip for anything else.
# Worker exit codes: 1 = it recorded a failed run itself; 2/3 = nothing was recorded.
[ "$no_searches" = 1 ] && SOURCES=()
for src in ${SOURCES[@]+"${SOURCES[@]}"}; do
  file="$INBOX/$src-$TODAY.json"
  meta="$file.meta.json"
  marker="$INBOX/$src-$TODAY.skipped.txt"
  result="$(grep -E "^RESULT $src " "$out" 2>/dev/null | tail -n 1 || true)"

  if [ -f "$file" ]; then
    # Only a scrape that reached the last results page of every search may mark unseen
    # units stale: a meta listing a city stopped by a page cap is never complete.
    complete=""
    if [ -f "$meta" ] && node -e 'const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const capped = m.cappedCities ?? []; process.exit(m.complete === true && Array.isArray(capped) && capped.length === 0 ? 0 : 1)' "$meta" 2>/dev/null; then
      complete="--complete"
    fi
    ingest_rc=0
    ingest_err="$(mktemp -t daily-scrape-ingest.XXXXXX)"
    pnpm listings ingest "$file" --source "$src" $complete 2>"$ingest_err" || ingest_rc=$?
    cat "$ingest_err" >&2
    if [ "$ingest_rc" -eq 1 ]; then
      stamp "$src: ingest recorded a failed run, or skipped it while another ingest held the source (see the table above)"
      failed=1
    elif [ "$ingest_rc" -ne 0 ]; then
      skip "$src" "ingest failed: exit $ingest_rc: $(grep -v '^[[:space:]]*$' "$ingest_err" | tail -n 1)"
      failed=1
    else
      stamp "$src: ingested ${file##*/} ${complete:-(partial: no stale marking)}"
    fi
    rm -f "$ingest_err"
  fi

  if [ -f "$marker" ]; then
    # A challenge or sign-in wall: recorded after any partial ingest, so today shows the
    # skip. Renamed once recorded, so re-running --ingest-only does not record it twice.
    skip "$src" "$(head -c 500 "$marker")"
    mv "$marker" "$marker.recorded"
  elif [ ! -f "$file" ] && [ "$INGEST_ONLY" = 1 ]; then
    stamp "$src: no inbox file for $TODAY; nothing to ingest"
  elif [ ! -f "$file" ]; then
    if [ "$guard_failed" = 1 ]; then
      skip "$src" "URL guard self-test failed"
    else
      detail="${result#RESULT "$src" }"
      [ -n "$result" ] || detail="claude exit $claude_rc, no inbox file for $TODAY"
      skip "$src" "Chrome or Claude unavailable: $detail"
    fi
    failed=1
  fi

  # Galleries (AGE-58): photos merged into known postings. No run row and no stale
  # marking, so neither a failure nor a block here is recorded as the source's skip.
  gallery="$INBOX/$src-gallery-$TODAY.json"
  gallery_marker="$INBOX/$src-gallery-$TODAY.skipped.txt"
  if [ -f "$gallery" ]; then
    if pnpm listings ingest "$gallery" --source "$src" --gallery; then
      stamp "$src: ingested ${gallery##*/} (photos only)"
    else
      stamp "$src: gallery ingest failed (exit $?)"
      failed=1
    fi
  fi
  if [ -f "$gallery_marker" ]; then
    stamp "$src: gallery phase stopped: $(head -c 500 "$gallery_marker")"
    mv "$gallery_marker" "$gallery_marker.recorded"
  fi
done

# 4. Vibe-search vectors (AGE-50); idempotent, capped per day. It runs the model on the
# CPU for minutes, so not on battery (`caffeinate -s` keeps the Mac awake only on AC).
# Best effort: a failure is logged and does not change the exit code.
on_battery() { # pmset's first line: "Now drawing from 'Battery Power'" (no pmset: assume AC)
  case "$(pmset -g ps 2>/dev/null | head -n 1 || true)" in *"Battery Power"*) return 0 ;; esac
  return 1
}
if on_battery; then
  stamp "embed skipped: on battery power"
elif pnpm listings embed --limit 400 --deadline-minutes 150; then :; else
  stamp "embed failed (exit $?); continuing"
fi

# 5. Codex photo tags (AGE-51); idempotent, capped by Codex usage. It downloads photos
# and runs Codex for up to two hours, so not on battery either. Best effort, as embed.
if on_battery; then
  stamp "tag-photos skipped: on battery power"
elif pnpm listings tag-photos; then :; else
  stamp "tag-photos failed (exit $?); continuing"
fi

# 6. Google place ids for new apartment units (AGE-47); idempotent, capped per day.
if pnpm listings places-match --limit 200; then :; else
  stamp "places-match failed (exit $?)"
  failed=1
fi

stamp "daily-scrape end exit=$failed duration=$(( $(date +%s) - started ))s"
exit "$failed"
