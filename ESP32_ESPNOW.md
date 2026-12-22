# Dais — ESP-NOW voting boxes (any size council, set up from the website)

```
voter boxes (one per seat) ──radio──▶ master box ──USB──▶ council computer (bridge) ──▶ council server
```

No WiFi network is needed for the boxes. Every box runs the **same firmware**; which seat it is (and whether it is
the master) is stored on the chip and set from **Administration → Boards & Devices**.

## 1. Set up your boards (Administration → Boards & Devices)
Every board (Council, Land Use, BZA…) has its own seats, members and pass rule, but **all boards share the same boxes** — box N is seat N on whichever board is meeting. Build as many boxes as your largest board needs.
* **Number of voting seats** — default 5, up to 99. **Seat name** is what you call them (District, Ward, Seat…).
* Assign a member to each seat in the table. Shrinking the council un-seats anyone in a seat that no longer exists.
* **Acting chair** — the President presides by default. Press **Act as chair** on any seat to let that member preside
  instead. They get the *President Controls* tab and their box becomes the chair box. It resets when the meeting is archived.
* Rule: the chair presides and only votes — the chair cannot make or second a motion (tick *“The chair may also make and
  second motions”* to allow it). Enforced by the server, the boxes and the web page.

## 2. One-time: build the firmware
On any computer **with internet** (the Pi is fine if it has internet during setup):

```bash
./build-firmware.sh      # needs arduino-cli; installs the ESP32 core 2.0.17, writes public/firmware/council-espnow.bin
```
This is needed once (and again only after a firmware update). Afterwards flashing needs no internet.

## 3. Set up each box from the website
Administration → Boards & Devices → **Set up a voter box** (or *Set up master box*, or *Set up box* on a seat row):
1. Say what the box is and which seat it is for.
2. Plug the box into the computer with USB and press **Connect box**.
3. Press **Install firmware & set up**. The page flashes the chip and stores seat, channel and key, then reads them back
   to verify. **Blink its light** helps you label the box.

*Only change the setup* re-assigns a box that already has the firmware (e.g. moving it to another seat).

**Browser rules:** flashing uses Web Serial, so use **Chrome or Edge on a computer**, and open the site as
`http://localhost:3000` on the council computer (browsers block USB on plain `http://192.168.x.x` pages). Plug the
master in last-or-first as you like; boxes can be flashed one after another without reloading.
No Chrome? Flash `public/firmware/council-espnow.bin` at address 0x0 with any ESP32 tool, then type the one-line
`CFG …` command shown under *“Set up by hand”* in the wizard into a serial monitor (115200 baud).

## 4. Run the bridge on the council computer
Plug the **master** box into the computer and run `sudo ./install-espnow.sh` once (installs the `council-espnow` service).
The Boards & Devices page shows *Bridge running / Master connected / voter boxes heard* live.

## Using the boxes
| Button (voter) | Does |
|---|---|
| Green | Motion → make the motion, or second it · Voting → **FOR** |
| Red | **AGAINST** while voting |
| Yellow | **ABSTAIN** while voting |
A vote can be changed while voting is open.

**Chair box:** short presses work as above; **hold green 1.2 s = START** the next step (opens the motion → opens voting
once there is a motion and second → closes public comment); **hold red 1.2 s = CLOSE the vote**.

| Light | Meaning |
|---|---|
| 3 quick flashes, pause | box has no setup yet |
| Slow blink | can't hear the master (wrong channel/key, master off, out of range) |
| Double blink | no member is assigned to this seat |
| Fast pulse | voting open and you haven't voted |
| Solid | ready |
After a press: 1 long = recorded · 3 quick = motion made · 2 medium = seconded · 4 rapid = refused ·
5 rapid = no member in seat · 6 rapid = no answer from the master.

## Speaker timer box (public comment)

A fourth kind of box: an ESP32 with a small LCD and five buttons that sits at the podium or the secretary's desk and runs the public-comment timer. It talks through the same master box, so there is nothing extra to plug into the computer.

**Parts:** ESP32 dev board, one I2C LCD (20×4 or 16×2 with the usual PCF8574 "I2C backpack", address 0x27 or 0x3F, found automatically), 5 push buttons, optional active buzzer.

| Part | Pin |
|---|---|
| LCD SDA / SCL / 5 V / GND | GPIO 21 / GPIO 22 / VIN / GND |
| START button | GPIO 12 to GND |
| STOP button | GPIO 14 to GND |
| EXTEND button | GPIO 27 to GND |
| NEXT speaker button | GPIO 26 to GND |
| OVERRIDE button | GPIO 25 to GND |
| Buzzer (optional) | GPIO 13 (+) and GND |

Set it up from **Administration → Boards & Devices → ⏱ Set up the timer box** (choose the LCD size), or type `CFG role=timer channel=1 key=<your key> lcd=20x4`.

**Using it** (the speaker queue is the one on the Public Comment page, so you can mix web and box):
* **START** begins the clock. If nobody is up yet it loads the next waiting speaker first. **STOP** pauses.
* **EXTEND** adds the extension time from Settings (default 2 minutes).
* **NEXT** (hold for 1 second so it can't be hit by accident) marks the speaker done and loads the next one.
* **OVERRIDE** opens a set-time screen starting at the time now left: **START** adds 15 s, **STOP** takes off 15 s (hold to repeat), **OVERRIDE** again sends it, **NEXT** or **EXTEND** cancels. It also cancels itself after 30 seconds.
* The screen shows the speaker's name, time left of time allowed, a bar that shrinks, and the status (RUNNING, PAUSED, TIME UP!). Optional buzzer: one short beep at the warning time, one long beep at time-up.
* The web page has the same override: type `2:30` in the *Set time* box.

## Secretary: clearing a motion
**Meeting Floor → 🧹 Clear motion & votes** (on the Motion card and on the Live Vote card). It wipes the motion, second and
votes so a new motion can be made; the item stays open. Whatever had happened is first saved in the item's **voting
history**, so nothing is lost from the minutes or the PDF.

## PDF export
* **Archive → 📑 PDF with votes** (per meeting) and **📑 Current meeting PDF**, **Meeting Floor → 📑 PDF so far**.
* Contains every agenda item, motion/second, who presided, **every vote taken** (including cleared and deferral votes),
  each member's vote by seat, final tallies, deferral details and public-comment speakers.

## Troubleshooting
| Symptom | Fix |
|---|---|
| “Firmware not built yet” | run `./build-firmware.sh` once |
| Connect box button disabled | use Chrome/Edge, at `http://localhost:3000` on the council computer |
| Flasher hangs on “Connecting…” | hold the **BOOT** button on the board while it connects |
| Box blinks slowly | channel/key differ — set the box up again; check the master is plugged in and the bridge is running |
| Master shows “not connected” | check USB; `journalctl -u council-espnow -f` |

**Security note:** the key only keeps stray ESP-NOW traffic out; it is not encryption.
