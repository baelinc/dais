#!/bin/bash
# update.sh — Update the council system code without losing any data
#
# Usage:
#   bash update.sh                        — updates from a zip in your home dir
#   bash update.sh /path/to/council-system.zip  — updates from a specific zip
#
# Your meeting data (council_data.json) is always backed up and restored.

set -e

INSTALL_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKUP="$HOME/council_data_backup_$(date +%Y%m%d_%H%M%S).json"
DATA_FILE="$INSTALL_DIR/council_data.json"
ZIP="${1:-$HOME/council-system.zip}"

echo ""
echo "🏛  City Council — System Update"
echo "================================="
echo ""

# ── Find the zip ──────────────────────────────────────────────────
if [ ! -f "$ZIP" ]; then
    # Try to find it on any connected USB drive
    USB_ZIP=$(find /media/$USER /media/root /mnt -name "council-system.zip" 2>/dev/null | head -1)
    if [ -n "$USB_ZIP" ]; then
        ZIP="$USB_ZIP"
        echo "   Found zip on USB: $ZIP"
    else
        echo "   ✗ Could not find council-system.zip"
        echo ""
        echo "   Put the zip file on a USB drive and plug it in,"
        echo "   or copy it to your home directory (~/) first."
        echo ""
        echo "   You can also run:  bash update.sh /path/to/council-system.zip"
        exit 1
    fi
fi

echo "   Zip file:    $ZIP"
echo "   Install dir: $INSTALL_DIR"
echo ""

# ── Back up data ──────────────────────────────────────────────────
if [ -f "$DATA_FILE" ]; then
    cp "$DATA_FILE" "$BACKUP"
    echo "✓ Data backed up to: $BACKUP"
else
    echo "  (No existing data file found — fresh install)"
fi

# ── Stop the service ──────────────────────────────────────────────
echo "→ Stopping council service…"
sudo systemctl stop council-tv 2>/dev/null || true
sleep 1

# ── Extract the zip ───────────────────────────────────────────────
echo "→ Extracting update…"
TMP_DIR=$(mktemp -d)
unzip -q "$ZIP" -d "$TMP_DIR"

# Find the council-server folder inside the zip
SRC=$(find "$TMP_DIR" -name "server.js" -maxdepth 3 | head -1 | xargs dirname)
if [ -z "$SRC" ]; then
    echo "✗ Could not find server.js in the zip. Is this the right file?"
    rm -rf "$TMP_DIR"
    exit 1
fi

# ── Copy only code files — never overwrite data ───────────────────
echo "→ Installing updated files…"
cp "$SRC/server.js"           "$INSTALL_DIR/server.js"
cp "$SRC/public/index.html"   "$INSTALL_DIR/public/index.html"
cp "$SRC/tv-kiosk.sh"         "$INSTALL_DIR/tv-kiosk.sh"
cp "$SRC/start.sh"            "$INSTALL_DIR/start.sh"
cp "$SRC/start.bat"           "$INSTALL_DIR/start.bat"
cp "$SRC/update.sh"           "$INSTALL_DIR/update.sh"
# Copy setup.sh and diagnose.sh if present
[ -f "$SRC/setup.sh" ]    && cp "$SRC/setup.sh"    "$INSTALL_DIR/setup.sh"
[ -f "$SRC/diagnose.sh" ] && cp "$SRC/diagnose.sh" "$INSTALL_DIR/diagnose.sh"

# ESP-NOW bridge files (added in the ESP-NOW update) — copied when present in the zip
for f in pdf.js build-firmware.sh espnow-bridge.js council-espnow.service install-espnow.sh ESP32_ESPNOW.md ESP32_VOTING_DEVICE.md; do
    [ -f "$SRC/$f" ] && cp "$SRC/$f" "$INSTALL_DIR/$f"
done
if [ -d "$SRC/esp32" ]; then
    rm -rf "$INSTALL_DIR/esp32"
    cp -r "$SRC/esp32" "$INSTALL_DIR/esp32"
fi

# Web flasher library + any prebuilt firmware (a firmware you built yourself is kept unless the zip has a newer one)
if [ -d "$SRC/public/vendor" ]; then
    mkdir -p "$INSTALL_DIR/public/vendor"
    cp -r "$SRC/public/vendor/." "$INSTALL_DIR/public/vendor/"
fi
mkdir -p "$INSTALL_DIR/public/firmware"
if [ -d "$SRC/public/firmware" ] && [ -n "$(ls -A "$SRC/public/firmware" 2>/dev/null)" ]; then
    cp -r "$SRC/public/firmware/." "$INSTALL_DIR/public/firmware/"
fi

chmod +x "$INSTALL_DIR/"*.sh
rm -rf "$TMP_DIR"
echo "✓ Code files updated"

# ── Restore data ──────────────────────────────────────────────────
if [ -f "$BACKUP" ]; then
    cp "$BACKUP" "$DATA_FILE"
    echo "✓ Meeting data restored"
fi

# ── Restart service ───────────────────────────────────────────────
echo "→ Starting council service…"
sudo systemctl start council-tv 2>/dev/null || true
# Restart the ESP-NOW bridge if it is installed (it reconnects to the server by itself)
if systemctl list-unit-files 2>/dev/null | grep -q '^council-espnow'; then
    sudo systemctl restart council-espnow 2>/dev/null && echo "✓ ESP-NOW bridge restarted" || true
fi
sleep 2

if sudo systemctl is-active --quiet council-tv 2>/dev/null; then
    echo "✓ Service running"
else
    echo "  (Service not configured — run server manually with: node server.js)"
fi

# ── Done ─────────────────────────────────────────────────────────
echo ""
echo "╔══════════════════════════════════════════════════╗"
echo "║             ✅  Update Complete                  ║"
echo "╠══════════════════════════════════════════════════╣"
echo "║                                                  ║"
echo "║  Reload the browser on all devices to apply.    ║"
echo "║                                                  ║"
if [ -f "$BACKUP" ]; then
echo "║  Data backup saved at:                           ║"
echo "║  $(basename $BACKUP)         ║"
fi
echo "║                                                  ║"
echo "╚══════════════════════════════════════════════════╝"
echo ""
