#!/bin/bash
# Render and load the daily 08:00 LaunchAgent for the listings worker.
#   install.sh [repo-path]     repo-path defaults to the current git checkout root
#   PLIST_OUT_DIR=/some/dir install.sh --render-only   render there, do not load
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
LABEL="com.digitalhome.listings"
RENDER_ONLY=0
if [ "${1:-}" = "--render-only" ]; then RENDER_ONLY=1; shift; fi
REPO="${1:-$(git -C "$HERE" rev-parse --show-toplevel)}"
REPO="$(cd "$REPO" && pwd)"

PNPM="$(command -v pnpm || true)"
[ -n "$PNPM" ] || { echo "pnpm not found on PATH" >&2; exit 1; }
NODE_BIN="$(dirname "$(command -v node || echo /opt/homebrew/bin/node)")"
LOG_DIR="$HOME/Library/Logs/digital-home"
LOG="$LOG_DIR/listings.log"
OUT_DIR="${PLIST_OUT_DIR:-$HOME/Library/LaunchAgents}"
OUT="$OUT_DIR/$LABEL.plist"

mkdir -p "$LOG_DIR" "$OUT_DIR"
sed -e "s|__PNPM__|$PNPM|g" -e "s|__REPO__|$REPO|g" \
    -e "s|__NODE_BIN__|$NODE_BIN|g" -e "s|__LOG__|$LOG|g" \
    "$HERE/../launchd/$LABEL.plist.template" > "$OUT"
plutil -lint "$OUT"
echo "Rendered $OUT"
[ "$RENDER_ONLY" = 1 ] && exit 0

launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$UID" "$OUT"
echo "Loaded $LABEL: runs daily at 08:00 from $REPO. Log: $LOG"
