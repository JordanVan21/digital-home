#!/bin/bash
# Render and load the daily 08:00 LaunchAgent for the listings worker.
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
LOG_DIR="$HOME/Library/Logs/digital-home"
OUT_DIR="${PLIST_OUT_DIR:-$HOME/Library/LaunchAgents}"
OUT="$OUT_DIR/$LABEL.plist"

# Escape for XML text; perl then substitutes the values literally (no sed metacharacters).
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
export V_PNPM="$(xml "$PNPM")" V_REPO="$(xml "$REPO")" V_NODE_BIN="$(xml "$NODE_BIN")" \
       V_LOG="$(xml "$LOG_DIR/listings.log")" V_ERR_LOG="$(xml "$LOG_DIR/listings.err.log")"

mkdir -p "$LOG_DIR" "$OUT_DIR"
perl -pe 's/__PNPM__/$ENV{V_PNPM}/g; s/__REPO__/$ENV{V_REPO}/g; s/__NODE_BIN__/$ENV{V_NODE_BIN}/g; s/__ERR_LOG__/$ENV{V_ERR_LOG}/g; s/__LOG__/$ENV{V_LOG}/g' \
  "$HERE/../launchd/$LABEL.plist.template" > "$OUT"
plutil -lint "$OUT"
echo "Rendered $OUT"
[ "$RENDER_ONLY" = 1 ] && exit 0

launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$UID" "$OUT"
echo "Loaded $LABEL: runs daily at 08:00 from $REPO. Logs: $LOG_DIR/listings.log, listings.err.log"
