/*
 * Council ESP-NOW — ONE firmware for every box.
 *
 *   voter boxes (one per seat) ──ESP-NOW──▶ master box (USB, on the council computer) ──▶ espnow-bridge.js ──▶ council server
 *
 * Nothing is edited in this file per seat.  What the box *is* (role, seat number, radio channel, network key)
 * lives in the chip's flash and is set from the website: Admin → Seats & Devices → "Set up a device",
 * or by typing   CFG role=voter seat=3 channel=1 key=council-1a2b3c4d   on the serial monitor (115200 baud).
 *
 * Serial commands (both roles):   INFO     prints the current setup on one line
 *                                 CFG ...  saves role / seat / channel / key, then restarts
 *                                 ID       blinks the LED for 4 s so you can tell which box is which
 *                                 WIPE     erases the setup (box returns to "needs setup")
 *
 * Wiring of a voter (each button between the pin and GND, pull-ups are internal):
 *   GPIO 12  green   FOR  / make or second a motion   (chair: hold 1.2 s = START next step)
 *   GPIO 14  red     AGAINST                          (chair: hold 1.2 s = CLOSE the vote)
 *   GPIO 27  yellow  ABSTAIN
 * LED (GPIO 2):
 *   3 quick flashes + pause = box has no setup yet     slow blink = looking for the master
 *   double blink = no member assigned to this seat     fast pulse = voting open, cast yours      solid = ready
 * After a button press:  1 long = recorded · 3 quick = motion made · 2 medium = seconded ·
 *   4 rapid = refused · 5 rapid = no member in seat · 6 rapid = no answer from master
 *
 * Board: "ESP32 Dev Module".  Arduino-ESP32 core 2.0.x or 3.x.
 */
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <Preferences.h>

#define FW_VERSION "2.0"

const int BTN_FOR = 12, BTN_AGAINST = 14, BTN_ABSTAIN = 27;
const int LED_STATUS = 2;

// ───────── stored setup ─────────
static Preferences prefs;
static bool     configured = false;
static bool     isMaster   = false;
static uint8_t  SEAT       = 0;
static uint8_t  CHANNEL    = 1;
static char     NET_KEY[32] = "";

// ───────── packet — identical on every box ─────────
#define PKT_MAGIC 0xC7
enum : uint8_t { T_VOTE = 1, T_MOTION = 2, T_CMD = 3, T_HELLO = 4, T_STATUS = 10, T_ACK = 11 };
typedef struct __attribute__((packed)) {
  uint8_t  magic, type, district, a, b;
  uint16_t seq;
  uint16_t key;
  uint8_t  xsum;
} Pkt;

static uint16_t keyHash(const char* s) { uint16_t h = 0x811C; while (*s) { h ^= (uint8_t)*s++; h *= 0x0193; } return h; }
static uint16_t KEY;
static void seal(Pkt& p) {
  p.magic = PKT_MAGIC; p.key = KEY;
  uint8_t x = 0; const uint8_t* b = (const uint8_t*)&p;
  for (size_t i = 0; i < sizeof(Pkt) - 1; i++) x ^= b[i];
  p.xsum = x;
}
static bool valid(const Pkt& p) {
  if (p.magic != PKT_MAGIC || p.key != KEY) return false;
  uint8_t x = 0; const uint8_t* b = (const uint8_t*)&p;
  for (size_t i = 0; i < sizeof(Pkt) - 1; i++) x ^= b[i];
  return x == p.xsum;
}

enum : uint8_t { V_YES = 1, V_NO = 2, V_ABSTAIN = 3 };
enum : uint8_t { P_IDLE = 0, P_MOTION = 1, P_PUBLIC = 2, P_DISC = 3, P_VOTING = 4 };
enum : uint8_t { F_VOTING_OPEN = 1, F_ASSIGNED = 2, F_VOTED = 4, F_MOTION = 8, F_SECOND = 16, F_MY_MOTION = 32, F_CHAIR = 64 };
enum : uint8_t { R_OK = 0, R_NO_MEMBER = 2, R_SECONDED = 6, R_NO_REPLY = 0xFF };
enum : uint8_t { C_START = 1, C_CLOSE = 2 };

static const uint8_t BCAST[6] = { 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF };

static uint32_t ledOffAt = 0, identifyUntil = 0;

// ═════════════════════════ setup storage / serial commands ═════════════════════════
static void loadConfig() {
  prefs.begin("council", true);
  String role = prefs.getString("role", "");
  SEAT    = prefs.getUChar("seat", 0);
  CHANNEL = prefs.getUChar("chan", 1);
  String k = prefs.getString("key", "");
  prefs.end();
  strncpy(NET_KEY, k.c_str(), sizeof(NET_KEY) - 1); NET_KEY[sizeof(NET_KEY) - 1] = 0;
  isMaster = role == "master";
  configured = (isMaster || (role == "voter" && SEAT >= 1 && SEAT <= 99)) && k.length() >= 3 && CHANNEL >= 1 && CHANNEL <= 13;
}

static void printInfo() {
  uint8_t mac[6]; WiFi.macAddress(mac);
  Serial.printf("INFO fw=%s configured=%d role=%s seat=%u channel=%u key=%s mac=%02X:%02X:%02X:%02X:%02X:%02X\n",
    FW_VERSION, configured ? 1 : 0, !configured ? "none" : (isMaster ? "master" : "voter"), SEAT, CHANNEL, NET_KEY,
    mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}

// value of "name=" inside a CFG line ("" if absent)
static String cfgField(const String& line, const char* name) {
  String needle = String(name) + "=";
  int i = line.indexOf(needle);
  if (i < 0 || (i > 0 && line[i - 1] != ' ')) return "";
  int e = line.indexOf(' ', i);
  return line.substring(i + needle.length(), e < 0 ? line.length() : e);
}

static void doConfig(const String& line) {
  String role = cfgField(line, "role"), key = cfgField(line, "key");
  int seat = cfgField(line, "seat").toInt(), chan = cfgField(line, "channel").toInt();
  if (role != "master" && role != "voter") { Serial.println("ERR role must be master or voter"); return; }
  if (role == "voter" && (seat < 1 || seat > 99)) { Serial.println("ERR seat must be 1-99"); return; }
  if (chan < 1 || chan > 13) { Serial.println("ERR channel must be 1-13"); return; }
  if (key.length() < 3 || key.length() > 24) { Serial.println("ERR key must be 3-24 characters"); return; }
  prefs.begin("council", false);
  prefs.putString("role", role); prefs.putUChar("seat", role == "voter" ? seat : 0);
  prefs.putUChar("chan", chan);  prefs.putString("key", key);
  prefs.end();
  Serial.println("OK CFG saved, restarting");
  Serial.flush(); delay(400);
  ESP.restart();
}

// Called with each complete serial line.  Returns true if it was a setup command.
static bool setupCommand(const String& line) {
  if (line == "INFO") { loadConfig(); printInfo(); return true; }
  if (line.startsWith("CFG ")) { doConfig(line); return true; }
  if (line == "ID") { identifyUntil = millis() + 4000; Serial.println("OK ID"); return true; }
  if (line == "WIPE") { prefs.begin("council", false); prefs.clear(); prefs.end(); Serial.println("OK WIPE restarting"); Serial.flush(); delay(300); ESP.restart(); return true; }
  return false;
}

static void serialPump(void (*other)(const char*)) {
  static String line;
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n') {
      line.trim();
      if (line.length() && !setupCommand(line) && other) other(line.c_str());
      line = "";
    } else if (c != '\r' && line.length() < 120) line += c;
  }
}

static void ledWrite(bool on) { digitalWrite(LED_STATUS, on ? HIGH : LOW); }
static bool identifyBlink() {            // fast alternating blink while "ID" is active
  if (identifyUntil && millis() < identifyUntil) { ledWrite((millis() / 100) % 2); return true; }
  identifyUntil = 0; return false;
}


#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
#define RECV_SIG const esp_now_recv_info_t* info, const uint8_t* data, int len
#else
#define RECV_SIG const uint8_t* mac, const uint8_t* data, int len
#endif

static bool radioInit(esp_now_recv_cb_t cb) {
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_channel(CHANNEL, WIFI_SECOND_CHAN_NONE);
  if (esp_now_init() != ESP_OK) return false;
  esp_now_register_recv_cb(cb);
  esp_now_peer_info_t peer;
  memset(&peer, 0, sizeof(peer));
  memcpy(peer.peer_addr, BCAST, 6);
  peer.channel = CHANNEL;
  peer.encrypt = false;
  esp_now_add_peer(&peer);
  return true;
}

// ═════════════════════════ MASTER ═════════════════════════
#define RQ_SIZE 64
static Pkt rq[RQ_SIZE];
static volatile uint8_t qHead = 0, qTail = 0;
static portMUX_TYPE qMux = portMUX_INITIALIZER_UNLOCKED;

static void masterPacket(const uint8_t* data, int len) {
  if (len != (int)sizeof(Pkt)) return;
  Pkt p; memcpy(&p, data, sizeof(p));
  if (!valid(p)) return;
  if (p.type != T_VOTE && p.type != T_MOTION && p.type != T_CMD && p.type != T_HELLO) return;
  portENTER_CRITICAL(&qMux);
  uint8_t next = (qHead + 1) % RQ_SIZE;
  if (next != qTail) { rq[qHead] = p; qHead = next; }
  portEXIT_CRITICAL(&qMux);
}
static void masterRecv(RECV_SIG) { masterPacket(data, len); }

static void blinkLed() { ledWrite(true); ledOffAt = millis() + 60; }

static void masterLine(const char* line) {
  unsigned d, x, y;
  Pkt p; memset(&p, 0, sizeof(p));
  if (sscanf(line, "ST %u %u %u", &d, &x, &y) == 3)        { p.type = T_STATUS; p.district = d; p.a = x; p.b = y; }
  else if (sscanf(line, "AK %u %u %u", &d, &x, &y) == 3)   { p.type = T_ACK; p.district = d; p.seq = x; p.a = y; }
  else return;
  seal(p);
  for (int i = 0; i < 6; i++) {                              // big councils burst many lines: retry if the radio queue is full
    if (esp_now_send(BCAST, (uint8_t*)&p, sizeof(p)) == ESP_OK) break;
    delay(3);
  }
  delay(1);
  blinkLed();
}

static void masterSetup() {
  if (!radioInit(masterRecv)) { Serial.println("# ESP-NOW init failed, restarting"); delay(1500); ESP.restart(); }
  uint8_t mac[6]; WiFi.macAddress(mac);
  Serial.printf("# master mac %02X:%02X:%02X:%02X:%02X:%02X channel %u\n", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5], CHANNEL);
  delay(300);
  Serial.println("READY");
}

static void masterLoop() {
  for (;;) {
    Pkt p; bool have = false;
    portENTER_CRITICAL(&qMux);
    if (qTail != qHead) { p = rq[qTail]; qTail = (qTail + 1) % RQ_SIZE; have = true; }
    portEXIT_CRITICAL(&qMux);
    if (!have) break;
    Serial.printf("RX %u %u %u %u\n", p.district, p.type, p.a, p.seq);
    blinkLed();
  }
  serialPump(masterLine);
  static uint32_t lastHb = 0;
  if (millis() - lastHb > 5000) { lastHb = millis(); Serial.println("HB"); }
  if (identifyBlink()) return;
  if (ledOffAt && millis() > ledOffAt) { ledWrite(false); ledOffAt = 0; }
}

// ═════════════════════════ VOTER ═════════════════════════
static volatile uint8_t  stPhase = 0, stFlags = 0;
static volatile uint32_t stLastMs = 0;
static volatile uint16_t ackSeq = 0;
static volatile uint8_t  ackResult = 0;
static volatile bool     ackNew = false;
static uint16_t seqCounter;

static void voterPacket(const uint8_t* data, int len) {
  if (len != (int)sizeof(Pkt)) return;
  Pkt p; memcpy(&p, data, sizeof(p));
  if (!valid(p) || p.district != SEAT) return;
  if (p.type == T_STATUS) { stPhase = p.a; stFlags = p.b; stLastMs = millis(); }
  else if (p.type == T_ACK) { ackSeq = p.seq; ackResult = p.a; ackNew = true; }
}
static void voterRecv(RECV_SIG) { voterPacket(data, len); }

static uint8_t sendReliable(uint8_t type, uint8_t a) {
  Pkt p; memset(&p, 0, sizeof(p));
  p.type = type; p.district = SEAT; p.a = a; p.seq = ++seqCounter;
  seal(p);
  for (int attempt = 0; attempt < 5; attempt++) {
    ackNew = false;
    esp_now_send(BCAST, (uint8_t*)&p, sizeof(p));
    uint32_t t = millis();
    while (millis() - t < 250) {
      if (ackNew && ackSeq == p.seq) return ackResult;
      delay(3);
    }
  }
  return R_NO_REPLY;
}

static void flashLed(int times, int ms) {
  for (int i = 0; i < times; i++) { ledWrite(false); delay(ms); ledWrite(true); delay(ms); }
}
static void feedback(uint8_t result, bool wasMotion) {
  switch (result) {
    case R_OK:        if (wasMotion) flashLed(3, 90); else { ledWrite(false); delay(60); ledWrite(true); delay(500); } break;
    case R_SECONDED:  flashLed(2, 220); break;
    case R_NO_MEMBER: flashLed(5, 60); break;
    case R_NO_REPLY:  flashLed(6, 60); break;
    default:          flashLed(4, 80); break;
  }
}

static bool votingOpen()   { return stPhase == P_VOTING && (stFlags & F_VOTING_OPEN); }
static bool masterOnline() { return stLastMs != 0 && (millis() - stLastMs) < 6000; }
static bool amChair()      { return masterOnline() && (stFlags & F_CHAIR); }

// A vote can be changed while voting is open (same as the web page); the server keeps the last one.
static void castVote(uint8_t v) {
  if (!masterOnline() || !votingOpen()) return;
  feedback(sendReliable(T_VOTE, v), false);
}
static void pressFor() {
  if (!masterOnline()) { feedback(R_NO_REPLY, false); return; }
  if (votingOpen()) castVote(V_YES);
  else if (stPhase == P_MOTION) feedback(sendReliable(T_MOTION, 0), true);
}
static void pressAgainst() { castVote(V_NO); }
static void pressAbstain() { castVote(V_ABSTAIN); }
static void holdFor()     { if (masterOnline()) feedback(sendReliable(T_CMD, C_START), true); }
static void holdAgainst() { if (masterOnline()) feedback(sendReliable(T_CMD, C_CLOSE), false); }

// Chair boxes: green/red act on RELEASE (short press = normal), or fire a command once held 1.2 s.
struct Btn { int pin; void (*fn)(); void (*hold)(); bool down; bool fired; uint32_t changedAt; };
static Btn btns[3] = { { BTN_FOR, pressFor, holdFor, false, false, 0 }, { BTN_AGAINST, pressAgainst, holdAgainst, false, false, 0 }, { BTN_ABSTAIN, pressAbstain, nullptr, false, false, 0 } };
#define HOLD_MS 1200

static void pollButtons() {
  for (auto& b : btns) {
    bool down = digitalRead(b.pin) == LOW;
    bool chairBtn = b.hold && amChair();
    if (down != b.down && millis() - b.changedAt > 40) {
      b.down = down; b.changedAt = millis();
      if (down) { b.fired = false; if (!chairBtn) b.fn(); }
      else if (chairBtn && !b.fired) b.fn();
    }
    if (down && b.down && chairBtn && !b.fired && millis() - b.changedAt > HOLD_MS) { b.fired = true; b.hold(); }
  }
}

static void voterLed() {
  uint32_t t = millis(); bool on;
  if (!masterOnline())               on = (t / 500) % 2;
  else if (!(stFlags & F_ASSIGNED))  on = (t % 2000) < 100 || ((t % 2000) >= 250 && (t % 2000) < 350);
  else if (votingOpen() && !(stFlags & F_VOTED)) on = (t / 150) % 2;
  else                               on = true;
  ledWrite(on);
}

static void voterSetup() {
  for (auto& b : btns) pinMode(b.pin, INPUT_PULLUP);
  if (!radioInit(voterRecv)) { Serial.println("# ESP-NOW init failed, restarting"); delay(1500); ESP.restart(); }
  seqCounter = (uint16_t)esp_random();
  Serial.printf("# voter ready, seat %d, channel %u\n", SEAT, CHANNEL);
}

static void voterLoop() {
  serialPump(nullptr);
  if (identifyBlink()) { delay(5); return; }
  pollButtons();
  voterLed();
  static uint32_t lastHello = 0;
  if (millis() - lastHello > 3000) {
    lastHello = millis();
    Pkt p; memset(&p, 0, sizeof(p));
    p.type = T_HELLO; p.district = SEAT; p.seq = ++seqCounter;
    seal(p);
    esp_now_send(BCAST, (uint8_t*)&p, sizeof(p));
  }
  delay(5);
}

// ═════════════════════════ entry points ═════════════════════════
void setup() {
  Serial.begin(115200);
  pinMode(LED_STATUS, OUTPUT);
  WiFi.mode(WIFI_STA);                     // so INFO can report the MAC even when unconfigured
  loadConfig();
  KEY = keyHash(NET_KEY);
  delay(200);
  Serial.println();
  printInfo();
  if (!configured) { Serial.println("# NEEDS SETUP - use Admin > Seats & Devices in the council website"); return; }
  if (isMaster) masterSetup(); else voterSetup();
}

void loop() {
  if (!configured) {                       // 3 quick flashes, pause
    serialPump(nullptr);
    uint32_t t = millis() % 1600;
    ledWrite(t < 100 || (t > 200 && t < 300) || (t > 400 && t < 500));
    delay(5);
    return;
  }
  if (isMaster) masterLoop(); else voterLoop();
}
