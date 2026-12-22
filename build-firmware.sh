#!/usr/bin/env bash
# Build the ESP32 firmware that the website flashes (Admin -> Seats & Devices).
# Run this ONCE on any computer with internet (Linux, macOS, or the Pi itself). It:
#   1. installs arduino-cli if missing, 2. installs the ESP32 Arduino core 2.0.17,
#   3. compiles esp32/council_espnow, 4. writes public/firmware/council-espnow.bin + manifest.json.
# After that the web flasher can flash any number of boxes without internet.
set -euo pipefail
cd "$(dirname "$0")"
CORE_VERSION="${CORE_VERSION:-2.0.17}"
SKETCH="esp32/council_espnow"
OUT="public/firmware"
FQBN="esp32:esp32:esp32"

if ! command -v arduino-cli >/dev/null 2>&1; then
  echo "arduino-cli not found. Install it from https://arduino.github.io/arduino-cli/ (or: brew install arduino-cli) and re-run." >&2
  exit 1
fi
arduino-cli core update-index \
  --additional-urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
arduino-cli core install "esp32:esp32@${CORE_VERSION}" \
  --additional-urls https://espressif.github.io/arduino-esp32/package_esp32_index.json

BUILD="$(mktemp -d)"
arduino-cli compile --fqbn "$FQBN" --export-binaries --build-path "$BUILD" "$SKETCH"

# merged image (bootloader + partitions + boot_app0 + app) so it can be flashed at address 0x0
MERGED="$BUILD/council_espnow.ino.merged.bin"
[ -f "$MERGED" ] || { echo "merged binary not produced by arduino-cli" >&2; exit 1; }

mkdir -p "$OUT"
cp "$MERGED" "$OUT/council-espnow.bin"
VERSION="$(grep -o '#define FW_VERSION "[^"]*"' "$SKETCH/council_espnow.ino" | cut -d'"' -f2)"
SIZE="$(wc -c < "$OUT/council-espnow.bin" | tr -d ' ')"
SHA="$( (sha256sum "$OUT/council-espnow.bin" 2>/dev/null || shasum -a 256 "$OUT/council-espnow.bin") | cut -d' ' -f1)"
cat > "$OUT/manifest.json" <<JSON
{ "version": "$VERSION", "chipFamily": "ESP32", "offset": 0, "file": "council-espnow.bin",
  "size": $SIZE, "sha256": "$SHA", "built": "$(date -u +%Y-%m-%dT%H:%M:%SZ)", "core": "$CORE_VERSION" }
JSON
rm -rf "$BUILD"
echo "Done: $OUT/council-espnow.bin ($SIZE bytes) — now use Admin -> Seats & Devices to flash boxes."
