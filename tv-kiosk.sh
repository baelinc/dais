#!/bin/bash
# tv-kiosk.sh
# Run this on the Raspberry Pi to:
#   1. Start the council server
#   2. Open Chromium in full-screen kiosk mode on the HDMI display
#      pointing directly at the Public Display (TV) screen

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-3000}"
URL="http://localhost:$PORT/?kiosk=tv"

echo ""
echo "🏛  City Council — TV Kiosk Mode"
echo "================================="
echo "   Server port: $PORT"
echo "   Display URL:  $URL"
echo ""

# ── 1. Kill anything already using the port ──────────────────────
fuser -k ${PORT}/tcp 2>/dev/null

# ── 2. Start the Node server in the background ───────────────────
cd "$SCRIPT_DIR"
node server.js &
SERVER_PID=$!
echo "   Server PID: $SERVER_PID"

# Wait until the server is accepting connections
for i in $(seq 1 20); do
    curl -s --max-time 1 "http://localhost:$PORT/api/health" > /dev/null 2>&1 && break
    sleep 0.5
done
echo "   Server ready."

# ── 3. Launch Chromium in kiosk mode ─────────────────────────────
# Disable screen blanking / power saving first
xset s off 2>/dev/null
xset s noblank 2>/dev/null
xset -dpms 2>/dev/null

# Pick whichever Chromium binary is installed
BROWSER=""
for b in chromium-browser chromium google-chrome google-chrome-stable; do
    if command -v "$b" &>/dev/null; then BROWSER="$b"; break; fi
done

if [ -z "$BROWSER" ]; then
    echo ""
    echo "   ⚠  No Chromium/Chrome found."
    echo "   Install it with:  sudo apt-get install -y chromium-browser"
    echo "   Then re-run this script."
    echo ""
    # Keep server running even if browser fails
    wait $SERVER_PID
    exit 1
fi

echo "   Browser: $BROWSER"
echo ""

# Remove Chromium's crash-restore prompt so it launches cleanly
rm -f ~/.config/chromium/Default/Preferences 2>/dev/null
mkdir -p ~/.config/chromium/Default
echo '{"profile":{"exit_type":"Normal"}}' > ~/.config/chromium/Default/Preferences

$BROWSER \
    --kiosk \
    --noerrdialogs \
    --disable-infobars \
    --no-first-run \
    --disable-restore-session-state \
    --disable-session-crashed-bubble \
    --disable-features=TranslateUI \
    --disable-pinch \
    --overscroll-history-navigation=0 \
    --check-for-update-interval=31536000 \
    "$URL" &
BROWSER_PID=$!
echo "   Browser PID: $BROWSER_PID"

# ── 4. Keep script alive; clean up on exit ────────────────────────
trap "echo 'Shutting down…'; kill $BROWSER_PID $SERVER_PID 2>/dev/null; exit 0" SIGINT SIGTERM

wait $SERVER_PID
