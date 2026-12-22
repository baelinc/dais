# Dais — Council Meeting System

<img src="public/logo-full.svg" width="320" alt="Dais">


A real-time, multi-device meeting management system for city councils.
Runs on a Raspberry Pi (or any computer) — zero cloud, zero subscriptions.

---

## How It Works

- A **Node.js server** runs on one computer (ideally a Raspberry Pi)
- All devices (tablets, phones, TV) connect to it over your local WiFi
- Every change is **instantly synced** to all connected devices via WebSocket
- All data is **automatically saved** to `council_data.json` — survives restarts

---

## Quick Start

### Raspberry Pi (recommended)

```bash
# 1. Install Node.js (one-time)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# 2. Copy this folder to the Pi
# 3. Start the server
chmod +x start.sh
./start.sh
```

### Windows
Double-click `start.bat`

### Mac / Linux
```bash
chmod +x start.sh
./start.sh
```

---

## Connecting Devices

1. Make sure **all devices are on the same WiFi network** as the server computer
2. Find the Pi's IP address (shown when the server starts, or run `hostname -I`)
3. On each device, open a browser and go to: `http://<pi-ip>:3000`
4. For the **TV display**: open the same URL and click "Public Display"
5. For the **secretary/members**: click "Council Login" and select your name

---

## File Structure

```
council-server/
├── server.js           ← Node.js server (zero dependencies)
├── council_data.json   ← Auto-created, all your data lives here
├── public/
│   └── index.html      ← The entire frontend (one file)
├── start.sh            ← Linux/Mac/Pi startup script
├── start.bat           ← Windows startup script
└── README.md
```

---

## Boards (Council, Land Use, BZA…)

One Dais server can run any number of **boards**. Each board has its own name, number of voting seats, seat name (District / Ward / Place…), member list, and **pass rule**. Set them up under **Administration → 🏛 Boards & Devices**; add people to boards (with a seat and a role of Member or President/Chair) under **Users**. The same person can sit on several boards with a different seat on each.

- **Meetings belong to a board**, chosen when the meeting is created. The board of the meeting in progress decides who may vote, who chairs, and which rule applies. Boards meet on different days, so they share the same voting boxes: box 3 is always seat 3. The boxes and bridge cover the largest board.
- **Pass rule** (changeable per board at any time): simple majority (more For than Against); majority of all members; two-thirds; three-fourths; any other percentage; or a fixed number of For votes. Percentages can be counted against votes cast, members voting (abstentions count), or all members. The rule in force is printed on the PDF and stored with every vote round in the archive.
- **Visibility:** admins and the secretary see every board. Everyone else sees only the meetings and archive of boards they belong to. Note: this is a convenience filter in the screen, not security. Sign-in is still "pick your name" with no passwords, so add real accounts and HTTPS before exposing Dais beyond the council room.
- Existing data upgrades automatically: everything becomes a board called **City Council** with its old seat count, label and members.

## Speaker timer box

The public-comment timer can also be run from an ESP32 box with an LCD and five buttons (start, stop, extend, next speaker, override time). See "Speaker timer box" in `ESP32_ESPNOW.md` for parts, wiring and use.

## Roles

| Role       | Access |
|------------|--------|
| Admin      | Everything |
| Secretary  | Dashboard, Meetings, Meeting Floor, Public Comment, Archive |
| President  | President Controls, My Vote, View Agenda |
| Member     | My Vote, View Agenda |

---

## Real-Time Features

- **Secretary** activates an agenda item → all members instantly see it on "My Vote"
- **Secretary** opens voting → all members' screens switch to YES/NO/ABSTAIN buttons
- **Member** casts a vote → secretary and TV display update in real time
- **Speaker timer** counts down on all devices simultaneously (server-side tick)
- **Public comment sign-up** from citizens appears instantly in the secretary queue

---

## Backup & Restore

- Data is stored in `council_data.json`
- To back up: copy that file somewhere safe
- To restore: replace the file and restart the server
- To export from the app: Admin → System → Export All Data

---

## Raspberry Pi Auto-Start (Optional)

To have the server start automatically when the Pi boots:

```bash
# Create a systemd service
sudo nano /etc/systemd/system/council.service
```

Paste this (update the path):
```ini
[Unit]
Description=City Council Meeting System
After=network.target

[Service]
Type=simple
User=pi
WorkingDirectory=/home/pi/council-server
ExecStart=/usr/bin/node /home/pi/council-server/server.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Then run:
```bash
sudo systemctl enable council
sudo systemctl start council
```

---

## Port

Default port is **3000**. To change it:
```bash
PORT=8080 node server.js
```

Or on Windows: set `PORT=8080` before running.


## ESP32 District Voting Devices

Each council member seat is assigned a **district number** (1–5). The ESP32 device at that seat never needs a hardcoded user ID — it uses the district number to find whoever is currently active in that seat.

### API Endpoints

#### Poll seat status (run every 2–5 seconds)
```
GET http://192.168.4.1:3000/api/district/1
```
Response:
```json
{
  "ok": true,
  "district": 1,
  "userId": 3,
  "name": "Sarah Kowalski",
  "role": "member",
  "phase": "voting",
  "votingOpen": true,
  "myVote": null
}
```
- `phase`: idle | motion | voting | public_comment
- `votingOpen`: true when it's time to vote
- `myVote`: null if not yet voted, or "yes" / "no" / "abstain"

#### Cast a vote
```
POST http://192.168.4.1:3000/api/district/1/vote
Content-Type: application/json

{"vote": "yes"}
```
`vote` must be `"yes"`, `"no"`, or `"abstain"`.

Response:
```json
{"ok": true, "userId": 3, "name": "Sarah Kowalski", "district": 1, "vote": "yes"}
```

### Minimal Arduino sketch flow
```cpp
void loop() {
  // 1. Poll for status
  HTTPClient http;
  http.begin("http://192.168.4.1:3000/api/district/1");
  int code = http.GET();
  // Parse JSON → check votingOpen, myVote

  // 2. When votingOpen == true and button pressed:
  http.begin("http://192.168.4.1:3000/api/district/1/vote");
  http.addHeader("Content-Type", "application/json");
  http.POST("{\"vote\":\"yes\"}");
}
```

### Swapping a council member
1. In Admin → Members & Staff, uncheck **Active** on the outgoing member
2. Add the new member, set their Role to Council Member, assign their District
3. The ESP32 at that seat automatically resolves to the new person — no firmware change needed

