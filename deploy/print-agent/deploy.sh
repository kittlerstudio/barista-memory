#!/usr/bin/env bash
#
# Build the print agent here and install it on the Pi next to the printer.
#
#   deploy/print-agent/deploy.sh [ssh-target]      (default: $GAGGIMATE_PRINT_AGENT_SSH)
#
# Unlike the server, the kiosk does not run a git checkout: it is a Pi Zero
# 2 W sharing 415 MB with the kiosk browser, and `npm ci` plus `tsc` for the
# whole project there would cost more than the agent ever will. It gets the
# five compiled printer modules and dbus-next (~1.4 MB, pure JavaScript).
# What runs is still a commit you can name: the tree must be clean, and the
# short hash goes into VERSION, which /health and the Settings page show.
set -euo pipefail

HERE="$(cd "$(dirname "$0")/../.." && pwd)"
[[ -f "$HERE/.env" ]] && { set -a; . "$HERE/.env"; set +a; }
TARGET="${1:-${GAGGIMATE_PRINT_AGENT_SSH:?give an ssh target or set GAGGIMATE_PRINT_AGENT_SSH in .env}}"
REMOTE_DIR=barista-print-agent   # relative to the ssh user's home

cd "$HERE"
if [[ -n "$(git status --porcelain)" ]]; then
  echo "working tree is not clean; commit first, so VERSION names what is deployed" >&2; exit 1
fi
version="$(git rev-parse --short HEAD)"

# The checkout's own compiler (npm ci), never one npx might fetch.
"$HERE/node_modules/.bin/tsc" -p .
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
node deploy/print-agent/bundle.mjs "$stage/bundle" "$version"
mkdir -p "$stage/bundle/deploy"
# Without the CRs a Windows checkout (core.autocrlf) puts in: sh on the Pi
# reads "set -eu\r" as an error.
for f in setup.sh barista-print-agent.service; do tr -d '\r' < "deploy/print-agent/$f" > "$stage/bundle/deploy/$f"; done
chmod +x "$stage/bundle/deploy/setup.sh"

# cd, not tar -C: GNU tar on Windows reads "C:/..." as a remote host.
(cd "$stage/bundle" && tar -czf - .) | ssh -o BatchMode=yes "$TARGET" "rm -rf ~/$REMOTE_DIR.new && mkdir ~/$REMOTE_DIR.new && tar -xzf - -C ~/$REMOTE_DIR.new"

# Load the module graph before switching over: a module missing from the
# bundle fails here, not in the service. Importing does not start the agent.
ssh -o BatchMode=yes "$TARGET" bash -s "$REMOTE_DIR" <<'REMOTE'
set -euo pipefail
dir="$HOME/$1"
command -v node >/dev/null || { echo "no node on this host yet: the swap goes ahead, setup.sh installs it" >&2; }
if command -v node >/dev/null; then
  (cd "$dir.new" && node --input-type=module -e 'await import("./printer/agent.js")')
fi
rm -rf "$dir.old"
[ -d "$dir" ] && mv "$dir" "$dir.old"
mv "$dir.new" "$dir"
echo "installed $(cat "$dir/VERSION") in $dir"
REMOTE

if ssh -o BatchMode=yes "$TARGET" systemctl cat barista-print-agent >/dev/null 2>&1; then
  echo "restarting the service (sudo on $TARGET asks for your password):"
  ssh -t "$TARGET" "sudo systemctl restart barista-print-agent && sleep 2 && systemctl is-active barista-print-agent && curl -sS -m 3 http://127.0.0.1:8093/health; echo"
else
  echo "first install — run once (sudo asks for your password):"
  echo "  ssh -t $TARGET sudo ~/$REMOTE_DIR/deploy/setup.sh"
fi
