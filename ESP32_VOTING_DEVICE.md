# Dais — ESP32 Voting Device (WiFi version)

> **Looking for the no-WiFi version?** See `ESP32_ESPNOW.md`: voting boxes talk to a master ESP32 on the council computer over ESP-NOW. This document describes the WiFi/HTTP version, which still works.

## Overview
Each council seat is assigned a **district number** (1–5). The ESP32 device is programmed with only its district number — no user IDs, no names. When a council member changes, you update their district in the admin panel. The device automatically resolves to whoever is currently active in that seat.

---

## Hardware

| Component | Details |
|-----------|---------|
| Board | ESP32 DevKit (any variant) |
| Button 1 | Green — GPIO 12 — **FOR** / Make Motion / Second Motion |
| Button 2 | Red — GPIO 14 — **AGAINST** |
| Button 3 | Yellow — GPIO 27 — **ABSTAIN** |
| Status LED | GPIO 2 (built-in) |
| Power | USB or 3.7V LiPo with TP4056 charger |

Wire each button between its GPIO pin and GND. `INPUT_PULLUP` mode — no resistors needed.

---

## Programming a Device

Each device only needs **one line changed**:

```cpp
const int DISTRICT = 1;   // ← Change this to 1, 2, 3, 4, or 5
```

That's it. No user IDs. No names. When the council member for District 1 changes:
1. In Admin → Members & Staff, set the new member's District to **1**
2. Deactivate the old member (uncheck Active)
3. The device at seat 1 automatically resolves to the new person

---

## Arduino Sketch

```cpp
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>

// ── ONLY CHANGE THIS ─────────────────────────────────────────────
const int DISTRICT = 1;   // District seat number for this device (1–5)

// ── WIFI & SERVER (same for all devices) ─────────────────────────
const char* SSID     = "CouncilMeeting";
const char* PASSWORD = "council123";
const char* SERVER   = "http://192.168.4.1:3000";

// ── PIN DEFINITIONS ──────────────────────────────────────────────
const int BTN_FOR     = 12;   // Green  — For / Motion / Second
const int BTN_AGAINST = 14;   // Red    — Against
const int BTN_ABSTAIN = 27;   // Yellow — Abstain
const int LED_STATUS  = 2;    // Built-in LED

// ── STATE (resolved from server at runtime) ──────────────────────
int    resolvedUserId   = -1;   // Filled in by pollState()
String currentPhase     = "idle";
bool   votingOpen       = false;
bool   alreadyVoted     = false;
bool   madeMotion       = false;
bool   madeSecond       = false;
unsigned long lastPoll  = 0;
unsigned long lastPress = 0;
const unsigned long DEBOUNCE   = 300;
const unsigned long POLL_EVERY = 2000;

void setup() {
  Serial.begin(115200);
  pinMode(BTN_FOR,     INPUT_PULLUP);
  pinMode(BTN_AGAINST, INPUT_PULLUP);
  pinMode(BTN_ABSTAIN, INPUT_PULLUP);
  pinMode(LED_STATUS,  OUTPUT);

  Serial.printf("District %d device starting...\n", DISTRICT);
  WiFi.begin(SSID, PASSWORD);
  while (WiFi.status() != WL_CONNECTED) {
    digitalWrite(LED_STATUS, !digitalRead(LED_STATUS));
    delay(300);
  }
  digitalWrite(LED_STATUS, HIGH);
  Serial.println("Connected.");
  pollState();  // Get initial state
}

void loop() {
  if (millis() - lastPoll > POLL_EVERY) {
    pollState();
    lastPoll = millis();
  }
  if (millis() - lastPress < DEBOUNCE) return;

  bool pressFor     = digitalRead(BTN_FOR)     == LOW;
  bool pressAgainst = digitalRead(BTN_AGAINST) == LOW;
  bool pressAbstain = digitalRead(BTN_ABSTAIN) == LOW;

  if (!pressFor && !pressAgainst && !pressAbstain) return;
  lastPress = millis();

  if (resolvedUserId < 0) {
    Serial.println("No member assigned to this district yet.");
    flashLED(5, 80);
    return;
  }

  if (pressFor)     handleFor();
  if (pressAgainst) handleAgainst();
  if (pressAbstain) handleAbstain();
}

// ── Button handlers ──────────────────────────────────────────────

void handleFor() {
  if (currentPhase == "motion") {
    // Try motion first; if already made, try to second
    String result = postAction("MAKE_MOTION", "{\"userId\":" + String(resolvedUserId) + "}");
    if (result == "ok") {
      madeMotion = true;
      Serial.println("Motion made.");
      flashLED(3, 100);
    } else {
      result = postAction("SECOND_MOTION", "{\"userId\":" + String(resolvedUserId) + "}");
      if (result == "ok") {
        madeSecond = true;
        Serial.println("Seconded.");
        flashLED(2, 200);
      } else {
        Serial.println("Can't motion/second: " + result);
        flashLED(1, 50);
      }
    }
  } else if (currentPhase == "voting" && votingOpen) {
    castVote("yes");
  }
}

void handleAgainst() {
  if (currentPhase == "voting" && votingOpen) castVote("no");
}

void handleAbstain() {
  if (currentPhase == "voting" && votingOpen) castVote("abstain");
}

// ── Vote via district endpoint — no userId needed ────────────────

void castVote(const char* voteType) {
  if (WiFi.status() != WL_CONNECTED) return;
  HTTPClient http;
  String url = String(SERVER) + "/api/district/" + DISTRICT + "/vote";
  http.begin(url);
  http.addHeader("Content-Type", "application/json");
  String body = "{\"vote\":\"" + String(voteType) + "\"}";
  int code = http.POST(body);
  if (code == 200) {
    alreadyVoted = true;
    Serial.printf("Voted: %s\n", voteType);
    flashLED(1, 500);
  } else {
    Serial.printf("Vote failed: HTTP %d\n", code);
    flashLED(4, 80);
  }
  http.end();
}

// ── Motion/Second via user action endpoint ───────────────────────

String postAction(const char* action, String payloadJson) {
  if (WiFi.status() != WL_CONNECTED) return "no_wifi";
  HTTPClient http;
  http.begin(String(SERVER) + "/api/action");
  http.addHeader("Content-Type", "application/json");
  String body = "{\"action\":\"" + String(action) + "\",\"payload\":" + payloadJson + "}";
  int code = http.POST(body);
  String result = "error";
  if (code == 200) {
    StaticJsonDocument<256> doc;
    deserializeJson(doc, http.getString());
    result = doc["ok"].as<bool>() ? "ok" : doc["error"].as<String>();
  }
  http.end();
  return result;
}

// ── Poll district endpoint — resolves userId automatically ────────

void pollState() {
  if (WiFi.status() != WL_CONNECTED) {
    digitalWrite(LED_STATUS, LOW);
    WiFi.reconnect();
    return;
  }
  HTTPClient http;
  String url = String(SERVER) + "/api/district/" + DISTRICT;
  http.begin(url);
  int code = http.GET();
  if (code == 200) {
    StaticJsonDocument<512> doc;
    deserializeJson(doc, http.getString());
    if (doc["ok"].as<bool>()) {
      int newUserId = doc["userId"].as<int>();
      String newPhase = doc["phase"].as<String>();
      bool newVotingOpen = doc["votingOpen"].as<bool>();

      // If the district's member changed, reset flags
      if (newUserId != resolvedUserId) {
        Serial.printf("District %d now assigned to userId %d\n", DISTRICT, newUserId);
        resolvedUserId = newUserId;
        alreadyVoted = false;
        madeMotion = false;
        madeSecond = false;
      }

      // If phase changed, reset voting/motion flags
      if (newPhase != currentPhase) {
        Serial.printf("Phase: %s -> %s\n", currentPhase.c_str(), newPhase.c_str());
        alreadyVoted = false;
        if (newPhase == "motion") { madeMotion = false; madeSecond = false; }
        currentPhase = newPhase;
      }
      votingOpen = newVotingOpen;
      digitalWrite(LED_STATUS, HIGH);
    }
  } else if (code == 404) {
    // No member assigned to this district
    resolvedUserId = -1;
    Serial.printf("No active member for district %d\n", DISTRICT);
  }
  http.end();
}

// ── LED utility ──────────────────────────────────────────────────

void flashLED(int times, int ms) {
  for (int i = 0; i < times; i++) {
    digitalWrite(LED_STATUS, LOW);
    delay(ms);
    digitalWrite(LED_STATUS, HIGH);
    delay(ms);
  }
}
```

---

## How Phase → Buttons Work

| Phase | FOR button | AGAINST/ABSTAIN |
|-------|-----------|-----------------|
| `idle` | Ignored | Ignored |
| `motion` | Make motion (or second if motion exists) | Ignored |
| `voting` (open) | Vote FOR | Vote AGAINST / ABSTAIN |
| `voting` (closed) | Ignored | Ignored |
| `public_comment` | Ignored | Ignored |
| `discussion` | Ignored | Ignored |

The server rejects invalid actions silently — the device just flashes and moves on.

---

## LED Patterns

| Pattern | Meaning |
|---------|---------|
| Slow blink | Connecting to WiFi |
| Solid ON | Connected, assigned |
| 1 long flash (500ms) | Vote cast successfully |
| 3 quick flashes | Motion recorded |
| 2 medium flashes | Seconded |
| 5 rapid flashes | No member assigned to this district |
| 4 rapid flashes | Vote rejected (not open / already voted) |
| OFF | No WiFi |

---

## Arduino Libraries

Install via Arduino IDE → Library Manager:
- `ArduinoJson` by Benoit Blanchon (v6.x)

Board setup: Arduino IDE → Boards Manager → search "esp32" → install "ESP32 by Espressif"
