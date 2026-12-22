#!/bin/bash
# Dais — Council Meeting System — Start Script
# Run this on your Raspberry Pi to start the server

echo ""
echo "🏛  Dais — Council Meeting System"
echo "================================"

# Check Node.js
if ! command -v node &> /dev/null; then
    echo "❌ Node.js not found. Install it first:"
    echo "   curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -"
    echo "   sudo apt-get install -y nodejs"
    exit 1
fi

NODE_VER=$(node --version)
echo "✓ Node.js $NODE_VER"

# Get local IP
LOCAL_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
if [ -z "$LOCAL_IP" ]; then
    LOCAL_IP="<your-pi-ip>"
fi

echo ""
echo "📡 Starting server..."
echo ""
echo "   Local:    http://localhost:3000"
echo "   Network:  http://$LOCAL_IP:3000"
echo ""
echo "   All devices must connect to the same WiFi network as this Pi."
echo "   Open the Network URL on tablets, phones, and the TV browser."
echo ""
echo "Press Ctrl+C to stop."
echo ""

cd "$(dirname "$0")"
node server.js
