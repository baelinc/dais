#!/bin/bash
# diagnose.sh — Run this on the board to find out why the hotspot isn't broadcasting
# Usage: bash diagnose.sh

echo ""
echo "🔍 Council Hotspot Diagnostics"
echo "================================"
echo ""

# ── WiFi interfaces ───────────────────────────────────────────────
echo "[ WiFi Interfaces ]"
ip link show | grep -E "wl|state"
echo ""

# ── rfkill ────────────────────────────────────────────────────────
echo "[ rfkill status — anything 'blocked' here kills the hotspot ]"
rfkill list all
echo ""

# ── hostapd status ────────────────────────────────────────────────
echo "[ hostapd service status ]"
sudo systemctl status hostapd --no-pager -l
echo ""

# ── hostapd config ────────────────────────────────────────────────
echo "[ /etc/hostapd/hostapd.conf ]"
sudo cat /etc/hostapd/hostapd.conf 2>/dev/null || echo "FILE NOT FOUND"
echo ""

# ── /etc/default/hostapd ─────────────────────────────────────────
echo "[ /etc/default/hostapd ]"
cat /etc/default/hostapd 2>/dev/null || echo "FILE NOT FOUND"
echo ""

# ── hostapd journal (last 40 lines) ──────────────────────────────
echo "[ hostapd journal log — last 40 lines ]"
sudo journalctl -u hostapd -n 40 --no-pager
echo ""

# ── NetworkManager managed interfaces ────────────────────────────
echo "[ NetworkManager — is it managing the WiFi interface? ]"
if command -v nmcli &>/dev/null; then
    nmcli device status
    echo ""
    echo "NM unmanaged config:"
    cat /etc/NetworkManager/conf.d/council-unmanaged.conf 2>/dev/null || echo "(not set)"
else
    echo "NetworkManager not installed"
fi
echo ""

# ── wpa_supplicant processes ─────────────────────────────────────
echo "[ wpa_supplicant processes running ]"
ps aux | grep wpa_supplicant | grep -v grep || echo "none running"
echo ""

# ── dnsmasq status ───────────────────────────────────────────────
echo "[ dnsmasq status ]"
sudo systemctl status dnsmasq --no-pager -l
echo ""

# ── Current IP on wlan interfaces ────────────────────────────────
echo "[ IP addresses on wlan interfaces ]"
ip addr show | grep -A4 "wl"
echo ""

# ── Chip / driver info ───────────────────────────────────────────
echo "[ WiFi chip and driver ]"
lspci 2>/dev/null | grep -i wireless || true
lsusb 2>/dev/null | grep -i wireless || true
iw dev 2>/dev/null || true
echo ""

echo "================================"
echo "✅ Diagnostics complete."
echo "Copy and paste ALL of the above output when asking for help."
echo ""
