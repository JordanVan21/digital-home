#!/bin/bash
# Unload and remove the daily listings LaunchAgent.
set -euo pipefail
LABEL="com.digitalhome.listings"
launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "Removed $LABEL"
