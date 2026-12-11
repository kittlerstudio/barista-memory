#!/bin/sh
# One-time setup of the print agent on the Pi next to the printer. Run as
# root on that Pi, after deploy.sh has put the bundle in place:
#
#   ssh -t <kiosk> sudo ~/barista-print-agent/deploy/setup.sh
#
# Idempotent: it installs Node from Debian, turns on BlueZ experimental
# mode (the MXW01 connects only with PreferredBearer=le, see
# src/printer/bluez.ts), installs the systemd unit and starts it.
set -eu

[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
AGENT_USER="${SUDO_USER:-admin}"
HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="$(dirname "$HERE")"
[ -f "$DIR/printer/agent.js" ] || { echo "$DIR/printer/agent.js missing: run deploy.sh first" >&2; exit 1; }

# Node: Debian's own build (trixie ships 20.x), security updates through apt.
# The agent needs nothing newer: no node:sqlite, only http and dbus-next.
if ! command -v node >/dev/null 2>&1; then
  apt-get update -q
  apt-get install -y --no-install-recommends nodejs
fi
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' \
  || { echo "node $(node -v) is too old; 18 or newer is needed" >&2; exit 1; }

# BlueZ 5.80+ tries classic Bluetooth first on the MXW01 unless the device
# object's PreferredBearer can be set to le, and that property exists only
# with Experimental = true.
CONF=/etc/bluetooth/main.conf
if ! grep -Eq '^[[:space:]]*Experimental[[:space:]]*=[[:space:]]*true' "$CONF"; then
  cp -p "$CONF" "$CONF.bak-$(date +%F)"
  if grep -Eq '^#?[[:space:]]*Experimental[[:space:]]*=' "$CONF"; then
    sed -i -E 's/^#?[[:space:]]*Experimental[[:space:]]*=.*/Experimental = true/' "$CONF"
  else
    sed -i 's/^\[General\]$/[General]\nExperimental = true/' "$CONF"
  fi
  systemctl restart bluetooth
  echo "BlueZ: Experimental = true (backup $CONF.bak-$(date +%F))"
fi

# A soft-blocked radio cannot be powered on from D-Bus at all (PowerState
# "off-blocked"); barista-kiosk came that way. systemd-rfkill keeps the
# state across reboots. rfkill(8) is not installed on a minimal image, sysfs is.
for r in /sys/class/rfkill/rfkill*; do
  [ -e "$r/type" ] && [ "$(cat "$r/type")" = bluetooth ] && [ "$(cat "$r/soft")" = 1 ] || continue
  echo 0 > "$r/soft"
  echo "Bluetooth: unblocked $(basename "$r") (rfkill soft block)"
  sleep 2
done

[ -f /etc/default/barista-print-agent ] || cat > /etc/default/barista-print-agent <<'EOF'
# Read by barista-print-agent.service. Restart it after a change.
# PRINT_AGENT_PORT=8093
# PRINT_AGENT_BIND=0.0.0.0
# With a token set here, the server needs the same in GAGGIMATE_PRINT_AGENT_TOKEN.
# PRINT_AGENT_TOKEN=
EOF

sed -e "s#@USER@#$AGENT_USER#g" -e "s#@DIR@#$DIR#g" "$HERE/barista-print-agent.service" \
  > /etc/systemd/system/barista-print-agent.service
systemctl daemon-reload
systemctl enable barista-print-agent >/dev/null 2>&1
systemctl restart barista-print-agent
sleep 2
systemctl is-active --quiet barista-print-agent || { journalctl -u barista-print-agent -n 20 --no-pager; exit 1; }
PORT="$(sed -n 's/^PRINT_AGENT_PORT=//p' /etc/default/barista-print-agent | tail -1)"
curl -sS -m 3 "http://127.0.0.1:${PORT:-8093}/health" || true; echo
echo "barista-print-agent is running as $AGENT_USER from $DIR"
