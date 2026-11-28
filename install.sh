#!/bin/bash
# Replace /Applications/eyeREST.app with an app from this folder. Needs sudo
# only if the installed app isn't yours (the App Store installs it as root).
#   ./install.sh            installs the patched eyeREST.app
#   ./install.sh restore    reinstalls the original from eyeREST.app.orig
set -euo pipefail
cd "$(dirname "$0")"

APP="eyeREST.app"
[ "${1:-}" = restore ] && APP="eyeREST.app.orig"
[ -d "$APP" ] || { echo "No $APP here; run ./patch.sh first"; exit 1; }

DEST=/Applications/eyeREST.app
SUDO=""
if { [ -e "$DEST" ] && ! [ -w "$DEST" ]; } || ! [ -w /Applications ]; then SUDO=sudo; fi
# Ask for the password before quitting the running app, so a failed sudo leaves it running.
[ -z "$SUDO" ] || sudo -v

osascript -e 'quit app "eyeREST"' 2>/dev/null || true
pkill -x eyerest 2>/dev/null || true
$SUDO rm -rf "$DEST"
$SUDO ditto "$APP" "$DEST"
open "$DEST"
echo "Installed $APP to $DEST"
