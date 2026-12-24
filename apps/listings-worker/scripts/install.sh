#!/bin/bash
# Render and load the daily 08:00 LaunchAgent for the listings worker. It runs
# scripts/daily-scrape.sh: Craigslist, then Zillow/Apartments.com through Claude in Chrome.
#   install.sh [repo-path]     repo-path defaults to the MAIN checkout (not a worktree)
#   PLIST_OUT_DIR=/some/dir install.sh --render-only [repo-path]   render there, do not load
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
LABEL="com.digitalhome.listings"
RENDER_ONLY=0
if [ "${1:-}" = "--render-only" ]; then RENDER_ONLY=1; shift; fi

if [ -n "${1:-}" ]; then
  REPO="$1"
else
  # The git common dir is <main checkout>/.git even when run from a worktree.
  REPO="$(dirname "$(git -C "$HERE" rev-parse --path-format=absolute --git-common-dir)")"
fi
REPO="$(cd "$REPO" && pwd)"
case "$REPO/" in
  */.worktrees/*)
    echo "Refusing to schedule from a worktree ($REPO): it is disposable. Pass the main checkout path." >&2
    exit 1 ;;
esac

PNPM="$(command -v pnpm || true)"
[ -n "$PNPM" ] || { echo "pnpm not found on PATH" >&2; exit 1; }
NODE_BIN="$(dirname "$(command -v node || echo /opt/homebrew/bin/node)")"
CLAUDE="$(command -v claude || true)"
[ -n "$CLAUDE" ] || { echo "claude (Claude Code) not found on PATH: the daily job needs it for Zillow/Apartments.com" >&2; exit 1; }
LOG_DIR="$HOME/Library/Logs/digital-home"
OUT_DIR="${PLIST_OUT_DIR:-$HOME/Library/LaunchAgents}"
OUT="$OUT_DIR/$LABEL.plist"

# Escape for XML text; perl then substitutes the values literally (no sed metacharacters).
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
export V_PNPM_BIN="$(xml "$(dirname "$PNPM")")" V_CLAUDE_BIN="$(xml "$(dirname "$CLAUDE")")" V_REPO="$(xml "$REPO")" V_NODE_BIN="$(xml "$NODE_BIN")" \
       V_LOG="$(xml "$LOG_DIR/listings.log")" V_ERR_LOG="$(xml "$LOG_DIR/listings.err.log")"

mkdir -p "$LOG_DIR" "$OUT_DIR"
perl -pe 's/__PNPM_BIN__/$ENV{V_PNPM_BIN}/g; s/__CLAUDE_BIN__/$ENV{V_CLAUDE_BIN}/g; s/__REPO__/$ENV{V_REPO}/g; s/__NODE_BIN__/$ENV{V_NODE_BIN}/g; s/__ERR_LOG__/$ENV{V_ERR_LOG}/g; s/__LOG__/$ENV{V_LOG}/g' \
  "$HERE/../launchd/$LABEL.plist.template" > "$OUT"
plutil -lint "$OUT"
echo "Rendered $OUT"
[ "$RENDER_ONLY" = 1 ] && exit 0

launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$UID" "$OUT"
echo "Loaded $LABEL: runs daily-scrape.sh at 08:00 from $REPO. Logs: $LOG_DIR/listings.log, listings.err.log"
