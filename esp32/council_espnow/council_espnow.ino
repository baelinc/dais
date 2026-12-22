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
 * TIMER box (role=timer): speaker timer for public comment.  I2C LCD (PCF8574 backpack, 20x4 or 16x2) + 5 buttons:
 *   GPIO 21 SDA, GPIO 22 SCL (LCD)   GPIO 13 optional active buzzer (+ to GPIO, - to GND)
 *   GPIO 12 START   GPIO 14 STOP   GPIO 27 EXTEND (+ extra time)   GPIO 26 NEXT speaker (hold 1.2 s)
 *   GPIO 25 OVERRIDE: START = +15 s, STOP = -15 s (hold to repeat), OVERRIDE again = send, NEXT/EXTEND = cancel
 *   Set up with   CFG role=timer channel=1 key=... lcd=20x4      (lcd=16x2 for a small display)
 *
 * Board: "ESP32 Dev Module".  Arduino-ESP32 core 2.0.x or 3.x.
 */
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <Preferences.h>
#include <Wire.h>

#define FW_VERSION "2.1"

const int BTN_FOR = 12, BTN_AGAINST = 14, BTN_ABSTAIN = 27;
const int LED_STATUS = 2;

// ───────── stored setup ─────────
static Preferences prefs;
static bool     configured = false;
static bool     isMaster   = false;
static bool     isTimer    = false;
static uint8_t  LCD_COLS = 20, LCD_ROWS = 4;
static uint8_t  SEAT       = 0;
static uint8_t  CHANNEL    = 1;
static char     NET_KEY[32] = "";

// ───────── packet — identical on every box ─────────
#define PKT_MAGIC 0xC7
enum : uint8_t { T_VOTE = 1, T_MOTION = 2, T_CMD = 3, T_HELLO = 4, T_TCMD = 5, T_TSET = 6, T_STATUS = 10, T_ACK = 11, T_TIMER = 12, T_TEXT = 13 };
#define TIMER_ID 200      // the timer box answers to "seat" 200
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

// speaker name for the timer box (a different size from Pkt, so voter boxes ignore it)
typedef struct __attribute__((packed)) {
  uint8_t  magic, type, district;
  uint16_t key;
  char     text[20];
  uint8_t  xsum;
} TextPkt;
static void sealText(TextPkt& t) {
  t.magic = PKT_MAGIC; t.key = KEY;
  uint8_t x = 0; const uint8_t* b = (const uint8_t*)&t;
  for (size_t i = 0; i < sizeof(TextPkt) - 1; i++) x ^= b[i];
  t.xsum = x;
}
static bool validText(const TextPkt& t) {
  if (t.magic != PKT_MAGIC || t.key != KEY) return false;
  uint8_t x = 0; const uint8_t* b = (const uint8_t*)&t;
  for (size_t i = 0; i < sizeof(TextPkt) - 1; i++) x ^= b[i];
  return x == t.xsum;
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
  String lcd0 = prefs.getString("lcd", "20x4");
  prefs.end();
  strncpy(NET_KEY, k.c_str(), sizeof(NET_KEY) - 1); NET_KEY[sizeof(NET_KEY) - 1] = 0;
  String lcd = lcd0;
  isMaster = role == "master";
  isTimer  = role == "timer";
  if (isTimer) SEAT = TIMER_ID;
  LCD_COLS = lcd.startsWith("16") ? 16 : 20; LCD_ROWS = lcd.endsWith("x2") ? 2 : 4;
  configured = (isMaster || isTimer || (role == "voter" && SEAT >= 1 && SEAT <= 99)) && k.length() >= 3 && CHANNEL >= 1 && CHANNEL <= 13;
}

static void printInfo() {
  uint8_t mac[6]; WiFi.macAddress(mac);
  Serial.printf("INFO fw=%s configured=%d role=%s seat=%u channel=%u key=%s mac=%02X:%02X:%02X:%02X:%02X:%02X\n",
    FW_VERSION, configured ? 1 : 0, !configured ? "none" : (isMaster ? "master" : isTimer ? "timer" : "voter"), isTimer ? 0 : SEAT, CHANNEL, NET_KEY,
    mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
  if (isTimer) Serial.printf("INFO-LCD %ux%u\n", LCD_COLS, LCD_ROWS);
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
  if (role != "master" && role != "voter" && role != "timer") { Serial.println("ERR role must be master, voter or timer"); return; }
  String lcd = cfgField(line, "lcd"); if (lcd == "") lcd = "20x4";
  if (lcd != "20x4" && lcd != "16x2") { Serial.println("ERR lcd must be 20x4 or 16x2"); return; }
  if (role == "voter" && (seat < 1 || seat > 99)) { Serial.println("ERR seat must be 1-99"); return; }
  if (chan < 1 || chan > 13) { Serial.println("ERR channel must be 1-13"); return; }
  if (key.length() < 3 || key.length() > 24) { Serial.println("ERR key must be 3-24 characters"); return; }
  prefs.begin("council", false);
  prefs.putString("role", role); prefs.putUChar("seat", role == "voter" ? seat : 0);
  prefs.putUChar("chan", chan);  prefs.putString("key", key);  prefs.putString("lcd", lcd);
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
  if (p.type != T_VOTE && p.type != T_MOTION && p.type != T_CMD && p.type != T_HELLO && p.type != T_TCMD && p.type != T_TSET) return;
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
  else if (sscanf(line, "TM %u %u %u", &d, &x, &y) == 3)   { p.type = T_TIMER; p.district = TIMER_ID; p.seq = d > 65535 ? 65535 : d; p.a = x; p.b = y > 255 ? 255 : y; }
  else if (strncmp(line, "TN ", 3) == 0) {                   // speaker name for the timer box's display
    TextPkt t; memset(&t, 0, sizeof(t));
    t.type = T_TEXT; t.district = TIMER_ID;
    strncpy(t.text, line + 3, sizeof(t.text));
    sealText(t);
    for (int i = 0; i < 6; i++) { if (esp_now_send(BCAST, (uint8_t*)&t, sizeof(t)) == ESP_OK) break; delay(3); }
    delay(1); blinkLed();
    return;
  }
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


// ═════════════════════════ TIMER BOX (I2C LCD + 5 buttons) ═════════════════════════
const int TB_START = 12, TB_STOP = 14, TB_EXT = 27, TB_NEXT = 26, TB_OVR = 25, BUZZER = 13;
enum : uint8_t { TF_RUNNING = 1, TF_ACTIVE = 2, TF_EXPIRED = 4, TF_WARN = 8, TF_EXTENDED = 16, TF_MORE = 32 };

// -- minimal HD44780 driver for a PCF8574 "I2C backpack" (no library needed)
static uint8_t lcdAddr = 0;
static char lcdShown[4][21];
static void lcdExp(uint8_t d) { Wire.beginTransmission(lcdAddr); Wire.write(d | 0x08); Wire.endTransmission(); }   // 0x08 = backlight
static void lcdNibble(uint8_t v, bool rs) { uint8_t d = (v & 0xF0) | (rs ? 1 : 0); lcdExp(d); lcdExp(d | 0x04); delayMicroseconds(2); lcdExp(d); delayMicroseconds(60); }
static void lcdSend(uint8_t v, bool rs) { lcdNibble(v & 0xF0, rs); lcdNibble((v << 4) & 0xF0, rs); }
static bool lcdInit() {
  Wire.begin(21, 22); Wire.setClock(100000);
  const uint8_t tries[2] = { 0x27, 0x3F };
  for (uint8_t a : tries) { Wire.beginTransmission(a); if (Wire.endTransmission() == 0) { lcdAddr = a; break; } }
  if (!lcdAddr) return false;
  delay(60);
  lcdNibble(0x30, false); delay(5); lcdNibble(0x30, false); delay(5); lcdNibble(0x30, false); delay(1); lcdNibble(0x20, false);
  lcdSend(0x28, false); lcdSend(0x0C, false); lcdSend(0x01, false); delay(3); lcdSend(0x06, false);
  memset(lcdShown, 0, sizeof(lcdShown));
  return true;
}
static void lcdRow(uint8_t row, const char* text) {            // writes a whole row (padded), only if it changed
  if (!lcdAddr || row >= LCD_ROWS) return;
  char buf[21]; uint8_t n = 0;
  while (n < LCD_COLS && text[n]) { buf[n] = text[n]; n++; }
  while (n < LCD_COLS) buf[n++] = ' ';
  buf[n] = 0;
  if (!strcmp(buf, lcdShown[row])) return;
  strcpy(lcdShown[row], buf);
  static const uint8_t rowAddr[4] = { 0x00, 0x40, 0x14, 0x54 };
  lcdSend(0x80 | (rowAddr[row] + 0), false);
  for (uint8_t i = 0; i < LCD_COLS; i++) lcdSend((uint8_t)buf[i], true);
}

static volatile uint16_t tmSec = 0;
static volatile uint8_t  tmFlags = 0, tmMax5 = 0;
static volatile uint32_t tmLastMs = 0;
static char     tmName[21] = "";
static volatile bool tmNameNew = false;
static bool     ovrMode = false;
static uint16_t ovrSec = 0;
static uint32_t ovrLastTouch = 0, msgUntil = 0, buzzOffAt = 0;
static char     msgText[21] = "";

static void timerPacket(const uint8_t* data, int len) {
  if (len == (int)sizeof(TextPkt)) {
    TextPkt t; memcpy(&t, data, sizeof(t));
    if (!validText(t) || t.type != T_TEXT || t.district != TIMER_ID) return;
    char tmp[21]; memcpy(tmp, t.text, 20); tmp[20] = 0;
    for (int i = 0; tmp[i]; i++) if ((uint8_t)tmp[i] < 32 || (uint8_t)tmp[i] > 126) tmp[i] = '?';
    if (strcmp(tmp, tmName)) { strcpy(tmName, tmp); tmNameNew = true; }
    return;
  }
  if (len != (int)sizeof(Pkt)) return;
  Pkt p; memcpy(&p, data, sizeof(p));
  if (!valid(p) || p.district != TIMER_ID) return;
  if (p.type == T_TIMER) { tmSec = p.seq; tmFlags = p.a; tmMax5 = p.b; tmLastMs = millis(); }
  else if (p.type == T_ACK) { ackSeq = p.seq; ackResult = p.a; ackNew = true; }
}
static void timerRecv(RECV_SIG) { timerPacket(data, len); }

static void showMsg(const char* m) { strncpy(msgText, m, 20); msgText[20] = 0; msgUntil = millis() + 2500; }
static void beep(uint16_t ms) { digitalWrite(BUZZER, HIGH); buzzOffAt = millis() + ms; }
static bool timerLive() { return tmLastMs != 0 && millis() - tmLastMs < 6000; }
static void mmss(char* out, uint16_t sec) { snprintf(out, 8, "%02u:%02u", sec / 60, sec % 60); }

// seconds shown: counts down smoothly between updates while running
static uint16_t shownSec() {
  uint16_t s = tmSec;
  if ((tmFlags & TF_RUNNING) && (tmFlags & TF_ACTIVE)) { uint32_t e = (millis() - tmLastMs) / 1000; if (e > 2) e = 2; s = s > e ? s - e : 0; }
  return s;
}

static void timerSend(uint8_t type, uint8_t a, const char* okMsg) {
  if (!timerLive()) { showMsg("No link to Dais"); return; }
  uint8_t r = sendReliable(type, a);
  if (r == R_OK) showMsg(okMsg);
  else if (r == 5) showMsg("Nothing to do");
  else if (r == R_NO_REPLY) showMsg("No answer");
  else showMsg("Refused");
}

static void timerDraw() {
  char a[24], b[24], c[24], d[24], t1[8], t2[8];
  if (ovrMode) {
    mmss(t1, ovrSec);
    if (LCD_ROWS >= 4) {
      lcdRow(0, "OVERRIDE - SET TIME"); snprintf(b, sizeof(b), "      %s", t1); lcdRow(1, b);
      lcdRow(2, "START +15  STOP -15"); lcdRow(3, "OVR=send  NEXT=quit");
    } else { snprintf(a, sizeof(a), "SET TIME   %s", t1); lcdRow(0, a); lcdRow(1, "+:ST -:SP OK:OVR"); }
    return;
  }
  if (!timerLive()) {
    lcdRow(0, "Dais speaker timer"); lcdRow(1, "Waiting for Dais..."); lcdRow(2, ""); lcdRow(3, "");
    return;
  }
  bool active = tmFlags & TF_ACTIVE;
  uint16_t sec = shownSec();
  const char* status = !active ? ((tmFlags & TF_MORE) ? "Press START" : "No speaker")
                     : (tmFlags & TF_EXPIRED) ? "TIME UP!" : (tmFlags & TF_RUNNING) ? ((tmFlags & TF_WARN) ? "RUNNING - WARN" : "RUNNING")
                     : "PAUSED - START";
  bool showMsgNow = msgUntil && millis() < msgUntil;
  lcdRow(0, tmName[0] ? tmName : "-");
  mmss(t1, sec); mmss(t2, (uint16_t)tmMax5 * 5);
  if (LCD_ROWS >= 4) {
    if (active) snprintf(b, sizeof(b), "%s of %s%s", t1, t2, (tmFlags & TF_EXTENDED) ? "  +EXT" : ""); else snprintf(b, sizeof(b), "--:--");
    lcdRow(1, b);
    uint8_t n = 0; char bar[21];
    if (active && tmMax5) { n = (uint8_t)(((uint32_t)sec * LCD_COLS) / ((uint32_t)tmMax5 * 5)); if (n > LCD_COLS) n = LCD_COLS; if (sec > 0 && n == 0) n = 1; }
    for (uint8_t i = 0; i < LCD_COLS; i++) bar[i] = i < n ? (char)0xFF : '-';
    bar[LCD_COLS] = 0; lcdRow(2, bar);
    lcdRow(3, showMsgNow ? msgText : status);
  } else {
    if (showMsgNow) snprintf(b, sizeof(b), "%s", msgText);
    else if (active) snprintf(b, sizeof(b), "%s %s", t1, (tmFlags & TF_EXPIRED) ? "TIME UP" : (tmFlags & TF_RUNNING) ? "RUN" : "PAUSED");
    else snprintf(b, sizeof(b), "%s", status);
    lcdRow(1, b);
  }
}

struct TBtn { int pin; bool down; uint32_t changedAt, nextRepeat; bool fired; };
static TBtn tb[5] = { { TB_START, false, 0, 0, false }, { TB_STOP, false, 0, 0, false }, { TB_EXT, false, 0, 0, false }, { TB_NEXT, false, 0, 0, false }, { TB_OVR, false, 0, 0, false } };
enum { B_START, B_STOP, B_EXT, B_NEXT, B_OVR };

static void ovrAdjust(int delta) {
  int v = (int)ovrSec + delta; if (v < 0) v = 0; if (v > 1275) v = 1275; ovrSec = (uint16_t)v; ovrLastTouch = millis();
}
static void timerPress(int i) {          // button went down
  if (ovrMode) {
    ovrLastTouch = millis();
    if (i == B_START) { ovrAdjust(15); tb[i].nextRepeat = millis() + 500; }
    else if (i == B_STOP) { ovrAdjust(-15); tb[i].nextRepeat = millis() + 500; }
    else if (i == B_OVR) { ovrMode = false; timerSend(T_TSET, (uint8_t)(ovrSec / 5), "Time set"); }
    else { ovrMode = false; showMsg("Cancelled"); }
    return;
  }
  if (i == B_START) timerSend(T_TCMD, 1, "Started");
  else if (i == B_STOP) timerSend(T_TCMD, 2, "Stopped");
  else if (i == B_EXT) timerSend(T_TCMD, 3, "Time extended");
  else if (i == B_OVR) { ovrSec = (uint16_t)((shownSec() / 5) * 5); if (ovrSec > 1275) ovrSec = 1275; ovrMode = true; ovrLastTouch = millis(); }
  // B_NEXT acts on hold (below) so it cannot be hit by accident
}
static void timerButtons() {
  uint32_t now = millis();
  for (int i = 0; i < 5; i++) {
    TBtn& b = tb[i];
    bool down = digitalRead(b.pin) == LOW;
    if (down != b.down && now - b.changedAt > 40) {
      b.down = down; b.changedAt = now; b.fired = false;
      if (down) timerPress(i);
      else if (i == B_NEXT && !b.fired && !ovrMode) showMsg("Hold NEXT 1 sec");
    }
    if (b.down && ovrMode && (i == B_START || i == B_STOP) && b.nextRepeat && now > b.nextRepeat) { ovrAdjust(i == B_START ? 15 : -15); b.nextRepeat = now + 120; }
    if (b.down && i == B_NEXT && !ovrMode && !b.fired && now - b.changedAt > HOLD_MS) { b.fired = true; timerSend(T_TCMD, 4, "Next speaker"); }
  }
  if (ovrMode && now - ovrLastTouch > 30000) { ovrMode = false; showMsg("Override timed out"); }
}

static void timerSetup() {
  for (auto& b : tb) pinMode(b.pin, INPUT_PULLUP);
  pinMode(BUZZER, OUTPUT); digitalWrite(BUZZER, LOW);
  bool lcdOk = lcdInit();
  Serial.println(lcdOk ? "# LCD found" : "# LCD NOT FOUND (check SDA=21 SCL=22, address 0x27 or 0x3F)");
  if (!radioInit(timerRecv)) { Serial.println("# ESP-NOW init failed, restarting"); delay(1500); ESP.restart(); }
  seqCounter = (uint16_t)esp_random();
  lcdRow(0, "Dais speaker timer"); lcdRow(1, "Starting...");
  Serial.printf("# timer box ready, channel %u\n", CHANNEL);
}

static void timerLoop() {
  serialPump(nullptr);
  if (identifyBlink()) { if (lcdAddr) lcdRow(0, "** THIS BOX **"); delay(5); return; }
  timerButtons();
  // buzzer: short beep at the warning, long at time-up
  static uint8_t lastFlags = 0;
  uint8_t f = tmFlags;
  if ((f & TF_WARN) && !(lastFlags & TF_WARN)) beep(150);
  if ((f & TF_EXPIRED) && !(lastFlags & TF_EXPIRED)) beep(900);
  lastFlags = f;
  if (buzzOffAt && millis() > buzzOffAt) { digitalWrite(BUZZER, LOW); buzzOffAt = 0; }
  static uint32_t lastDraw = 0;
  if (millis() - lastDraw > 150) { lastDraw = millis(); timerDraw(); }
  ledWrite(timerLive() ? ((tmFlags & TF_RUNNING) ? (millis() / 250) % 2 : true) : (millis() / 500) % 2);
  static uint32_t lastHello = 0;
  if (millis() - lastHello > 3000) {
    lastHello = millis();
    Pkt p; memset(&p, 0, sizeof(p));
    p.type = T_HELLO; p.district = TIMER_ID; p.seq = ++seqCounter;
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
  if (isMaster) masterSetup(); else if (isTimer) timerSetup(); else voterSetup();
}

void loop() {
  if (!configured) {                       // 3 quick flashes, pause
    serialPump(nullptr);
    uint32_t t = millis() % 1600;
    ledWrite(t < 100 || (t > 200 && t < 300) || (t > 400 && t < 500));
    delay(5);
    return;
  }
  if (isMaster) masterLoop(); else if (isTimer) timerLoop(); else voterLoop();
}
