#!/bin/bash
# install-espnow.sh — install the ESP-NOW bridge as a service that starts at boot.
#
#   sudo bash install-espnow.sh
#
# Run it once. After that, update.sh keeps the bridge code current.

set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
RUN_USER="${SUDO_USER:-$USER}"
NODE_BIN="$(command -v node || true)"

echo ""
echo "📡 Council ESP-NOW bridge — install"
echo "===================================="

if [ -z "$NODE_BIN" ]; then
    echo "✗ Node.js not found. Install it first (the council server needs it too)."
    exit 1
fi
if [ ! -f "$DIR/espnow-bridge.js" ]; then
    echo "✗ espnow-bridge.js not found next to this script."
    exit 1
fi

# Serial ports belong to the 'dialout' group on Debian/Armbian/Ubuntu
if getent group dialout >/dev/null 2>&1; then
    usermod -aG dialout "$RUN_USER" 2>/dev/null && echo "✓ $RUN_USER is in the dialout group (serial access)"
fi

SERVICE=/etc/systemd/system/council-espnow.service
sed -e "s|COUNCIL_USER|$RUN_USER|g" \
    -e "s|COUNCIL_DIR|$DIR|g" \
    -e "s|COUNCIL_NODE|$NODE_BIN|g" \
    "$DIR/council-espnow.service" > "$SERVICE"
systemctl daemon-reload
systemctl enable council-espnow >/dev/null 2>&1
systemctl restart council-espnow
sleep 2

echo ""
if systemctl is-active --quiet council-espnow; then
    echo "✓ Bridge service is running."
else
    echo "✗ Bridge did not start. Check:  sudo journalctl -u council-espnow -n 30"
fi
echo ""
echo "Watch it live:   sudo journalctl -u council-espnow -f"
echo "Expect to see:   ✓ serial open: /dev/...   then   ✓ master ESP32 is up"
echo "                 and  'district N: device online'  as each voter box powers on."
echo ""
ls /dev/serial/by-id/ 2>/dev/null | sed 's/^/   serial device: /' || true
echo ""
