#!/usr/bin/env node
/**
 * espnow-bridge.js — Serial bridge between the ESP-NOW master ESP32 and the
 * council server.  Zero npm dependencies (Linux only).
 *
 *   voter ESP32s ──ESP-NOW──▶ master ESP32 ──USB serial──▶ THIS BRIDGE ──HTTP──▶ council server
 *
 * Serial protocol (newline-terminated ASCII, 115200 baud)
 *   master → bridge   RX <district> <type> <a> <seq>     a voter pressed something
 *                     HB / READY / "# text"              heartbeat / boot / debug
 *   bridge → master   ST <district> <phase> <flags>      seat status (master broadcasts it)
 *                     AK <district> <seq> <result>       answer to a voter request
 *                     TM <secLeft> <flags> <max/5>       speaker timer, for the timer box (district 200)
 *                     TN <text>                          speaker name for the timer box's display
 *   timer box (district 200) sends type 5 = TIMER COMMAND (a: 1 start 2 stop 3 extend 4 next speaker)
 *                                       6 = TIMER SET     (a: new remaining time in 5-second units)
 *   TM flags  1 running · 2 a speaker is up · 4 time is up · 8 warning · 16 extended · 32 more speakers waiting
 *
 * Packet types   1 = VOTE (a: 1 yes, 2 no, 3 abstain)   2 = MOTION/SECOND
 *                 3 = CHAIR COMMAND (a: 1 start next step, 2 close vote)   4 = HELLO
 * Phase codes    0 idle  1 motion  2 public_comment  3 discussion  4 voting  5 other
 * Flag bits      1 voting open · 2 seat has active member · 4 I voted ·
 *                8 motion made · 16 second made · 32 I made the motion · 64 I am the chair
 * Result codes   0 ok · 1 rejected/server error · 2 no member in seat · 3 wrong phase / voting closed ·
 *                4 not allowed (president) · 5 nothing to do · 6 ok, seconded
 *
 * Env:  SERIAL_PORT=/dev/ttyUSB0   COUNCIL_SERVER=http://127.0.0.1:3000   BAUD=115200
 */
'use strict';
const fs = require('fs');
const http = require('http');
const { execFileSync } = require('child_process');

const SERVER = (process.env.COUNCIL_SERVER || 'http://127.0.0.1:3000').replace(/\/$/, '');
const BAUD = String(process.env.BAUD || '115200');
const FIXED_PORT = process.env.SERIAL_PORT || (process.argv[2] && !process.argv[2].startsWith('-') ? process.argv[2] : null);
let SEAT_COUNT = 5;            // follows the council's setting (/api/seats), any size up to 99
const PHASES = { idle: 0, motion: 1, public_comment: 2, discussion: 3, voting: 4 };
const T_VOTE = 1, T_MOTION = 2, T_CMD = 3, T_HELLO = 4, T_TCMD = 5, T_TSET = 6;
const TIMER_ID = 200;
const VOTES = { 1: 'yes', 2: 'no', 3: 'abstain' };

const log = (...a) => console.log(new Date().toLocaleTimeString('en-GB'), ...a);

// ───────────────────────── serial port ─────────────────────────
let fd = null;
let rxBuf = '';
let lastLineAt = 0;
let reconnectTimer = null;

function findPort() {
  if (FIXED_PORT) return FIXED_PORT;
  try {
    const ids = fs.readdirSync('/dev/serial/by-id');
    if (ids.length) return '/dev/serial/by-id/' + ids[0];
  } catch (e) { /* none */ }
  try {
    const list = fs.readdirSync('/dev').filter(n => /^tty(USB|ACM)\d+$/.test(n)).sort();
    if (list.length) return '/dev/' + list[0];
  } catch (e) { /* none */ }
  return null;
}

function scheduleReconnect(why) {
  if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } fd = null; }
  if (why) log('⚠ serial:', why, '— retrying in 3s');
  if (!reconnectTimer) reconnectTimer = setTimeout(() => { reconnectTimer = null; openPort(); }, 3000);
}

function openPort() {
  const p = findPort();
  if (!p) return scheduleReconnect('no serial device found (is the master ESP32 plugged in?)');
  try {
    try { execFileSync('stty', ['-F', p, BAUD, 'raw', '-echo', '-hupcl', 'cs8', '-cstopb', '-parenb'], { stdio: 'ignore' }); }
    catch (e) { log('stty failed (continuing):', e.message.split('\n')[0]); }
    fd = fs.openSync(p, fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK);
  } catch (e) {
    return scheduleReconnect(`cannot open ${p}: ${e.code || e.message}` + (e.code === 'EACCES' ? ' (add user to the dialout group)' : ''));
  }
  log('✓ serial open:', p);
  rxBuf = '';
  lastLineAt = Date.now();
  lastSent.clear();
  const myFd = fd;
  const buf = Buffer.alloc(512);
  // Non-blocking poll instead of a blocking read: a blocked read pins a libuv worker thread
  // and stops the process from exiting on SIGTERM (systemd would wait 90 s on every restart).
  const timer = setInterval(() => {
    if (fd !== myFd) { clearInterval(timer); return; }
    try {
      for (;;) {
        const n = fs.readSync(myFd, buf, 0, buf.length, null);
        if (n === 0) { clearInterval(timer); return scheduleReconnect('port closed'); }
        feed(buf.toString('latin1', 0, n));
        if (n < buf.length) break;
      }
    } catch (e) {
      if (e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK') return;       // nothing to read right now
      clearInterval(timer);
      if (fd === myFd) scheduleReconnect(e.code || e.message);
    }
  }, 15);
}

function feed(text) {
  rxBuf += text;
  let i;
  while ((i = rxBuf.indexOf('\n')) >= 0) {
    const line = rxBuf.slice(0, i).replace(/\r$/, '').trim();
    rxBuf = rxBuf.slice(i + 1);
    if (line) onLine(line);
  }
  if (rxBuf.length > 512) rxBuf = '';
}

function sendLine(s) {
  if (fd === null) return false;
  for (let tries = 0; tries < 20; tries++) {
    try { fs.writeSync(fd, s + '\n'); return true; }
    catch (e) {
      if (e.code === 'EAGAIN') continue;
      scheduleReconnect('write failed: ' + (e.code || e.message));
      return false;
    }
  }
  return false;
}

// ───────────────────────── http helpers ─────────────────────────
function httpJson(method, path, body) {
  return new Promise(resolve => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(SERVER + path, {
      method, timeout: 4000,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
    }, res => {
      let s = '';
      res.on('data', d => { s += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { /* not json */ } resolve({ status: res.statusCode, json: j }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', e => resolve({ status: 0, json: null, error: e.message }));
    if (data) req.write(data);
    req.end();
  });
}
const getState = async () => {
  const r = await httpJson('GET', '/api/seats');
  if (r.status !== 200 || !r.json || !r.json.seats) return null;
  SEAT_COUNT = r.json.seatCount || SEAT_COUNT;
  return r.json;
};
const seatInfo = (st, d) => (st.seats || []).find(x => x.seat === d && x.userId) || null;

// ───────────────────────── status broadcast ─────────────────────────
const lastSent = new Map();   // district -> { line, at }
let serverWasUp = null;

function statusLine(st, d) {
  const u = seatInfo(st, d);
  let flags = 0;
  if (st.votingOpen) flags |= 1;
  if (u) flags |= 2;
  if (u && u.vote) flags |= 4;
  if (st.hasMotion) flags |= 8;
  if (st.hasSecond) flags |= 16;
  if (u && u.mover) flags |= 32;
  if (u && u.chair) flags |= 64;
  const phase = PHASES[st.phase] !== undefined ? PHASES[st.phase] : 5;
  return `ST ${d} ${phase} ${flags}`;
}

// speaker timer → timer box
let lastTM = { line: '', at: 0 }, lastTN = { line: '', at: 0 };
async function pushTimer(force) {
  const r = await httpJson('GET', '/api/timer');
  const t = r.status === 200 && r.json && r.json.ok ? r.json : null;
  if (!t) return;
  const sec = Math.min(65535, Math.max(0, t.secLeft | 0));
  let flags = 0;
  if (t.running) flags |= 1;
  if (t.active) flags |= 2;
  if (t.active && sec === 0) flags |= 4;
  if (t.running && sec > 0 && sec <= (t.warnTime || 60)) flags |= 8;
  if (t.extended) flags |= 16;
  if (t.waiting > 0) flags |= 32;
  const tm = `TM ${sec} ${flags} ${Math.min(255, Math.round((t.max || 0) / 5))}`;
  const text = t.active ? String(t.name).replace(/[^\x20-\x7e]/g, '?').slice(0, 20) : (t.waiting > 0 ? `${t.waiting} waiting` : 'No speaker');
  const tn = `TN ${text}`;
  const now = Date.now();
  if (force || tm !== lastTM.line || now - lastTM.at > 1500) { if (sendLine(tm)) lastTM = { line: tm, at: now }; }
  if (force || tn !== lastTN.line || now - lastTN.at > 3000) { if (sendLine(tn)) lastTN = { line: tn, at: now }; }
}

async function pushStatus(force) {
  const st = await getState();
  if (!st) {
    if (serverWasUp !== false) log('⚠ council server not reachable at', SERVER);
    serverWasUp = false;
    return null;
  }
  if (serverWasUp === false) log('✓ council server reachable again');
  serverWasUp = true;
  const now = Date.now();
  for (let d = 1; d <= SEAT_COUNT; d++) {
    const line = statusLine(st, d);
    const prev = lastSent.get(d);
    if (force || !prev || prev.line !== line || now - prev.at > 2000) {
      if (sendLine(line)) lastSent.set(d, { line, at: now });
    }
  }
  pushTimer(force);
  return st;
}

// ───────────────────────── request handling ─────────────────────────
const seen = new Map();       // "district" -> { seq, result, at }   (de-duplicates voter retries)
const online = new Map();     // district -> last heard (ms)

async function doVote(d, code) {
  const vote = VOTES[code];
  if (!vote) return 1;
  const r = await httpJson('POST', `/api/district/${d}/vote`, { vote });
  if (r.status === 200) return 0;
  if (r.status === 404) return 2;
  if (r.status === 409) return 3;
  return 1;
}

async function doMotion(d) {
  const st = await getState();
  if (!st) return 1;
  const u = seatInfo(st, d);
  if (!u) return 2;
  if (u.chair && !st.chairCanMove) return 4;            // the chair presides; moving is a council setting
  if (st.phase !== 'motion') return 3;
  let action, ok;
  if (!st.hasMotion) { action = 'MAKE_MOTION'; ok = 0; }
  else if (u.mover || st.hasSecond) return 5;
  else { action = 'SECOND_MOTION'; ok = 6; }
  const r = await httpJson('POST', '/api/action', { action, payload: { userId: u.userId } });
  return r.json && r.json.ok ? ok : 1;
}

// Chair box: a=1 → start whatever comes next, a=2 → close the vote.
async function doChairCmd(d, a) {
  const st = await getState();
  if (!st) return 1;
  const u = seatInfo(st, d);
  if (!u) return 2;
  if (!u.chair) return 4;
  let action;
  if (a === 2) {
    if (!st.votingOpen) return 5;
    action = 'CLOSE_VOTING';
  } else if (a === 1) {
    if (st.votingOpen) return 5;
    if (st.phase === 'public_comment') action = 'END_PUBLIC_COMMENT';
    else if ((st.phase === 'motion' || st.phase === 'discussion') && st.hasMotion && st.hasSecond) action = 'OPEN_VOTING';
    else if (st.phase === 'idle' && st.item && st.item.type === 'action') action = 'OPEN_MOTION';
    else return 3;
  } else return 1;
  const r = await httpJson('POST', '/api/action', { action, payload: {} });
  return r.json && r.json.ok ? 0 : 1;
}

// Timer box: commands go to the server, the answer goes back as an AK for district 200.
async function doTimerCmd(type, a) {
  let payload;
  if (type === T_TSET) payload = { cmd: 'set', seconds: a * 5 };
  else payload = { cmd: { 1: 'start', 2: 'stop', 3: 'extend', 4: 'next' }[a] };
  if (!payload.cmd) return 1;
  const r = await httpJson('POST', '/api/action', { action: 'TIMER_BOX', payload });
  return r.json && r.json.ok ? (r.json.result | 0) : 1;
}

// tell the server which devices we can hear, so the Admin page can show green/red dots
async function reportDevices() {
  const now = Date.now(), seats = {};
  for (let d = 1; d <= SEAT_COUNT; d++) { const t = online.get(d); seats[d] = !!(t && now - t < 10000); }
  const masterUp = fd !== null && now - lastLineAt < 8000;
  const tt = online.get(TIMER_ID);
  await httpJson('POST', '/api/devices/report', { master: masterUp ? 'connected' : null, seats, timer: !!(tt && now - tt < 10000) });
}

function markOnline(d) {
  const was = online.get(d);
  const nm = d === TIMER_ID ? 'timer box' : `district ${d}`;
  if (was === undefined) log(`${nm}: device online`);
  else if (was === 0) log(`${nm}: device back online`);
  online.set(d, Date.now());
}

async function onRequest(d, type, a, seq) {
  markOnline(d);
  if (type === T_HELLO) return;
  const prev = seen.get(d);
  if (prev && prev.seq === seq && Date.now() - prev.at < 15000) {      // voter retry — answer from cache
    sendLine(`AK ${d} ${seq} ${prev.result}`);
    return;
  }
  let result = 1;
  try {
    if (type === T_VOTE) result = await doVote(d, a);
    else if (type === T_MOTION) result = await doMotion(d);
    else if (type === T_CMD) result = await doChairCmd(d, a);
    else if (type === T_TCMD || type === T_TSET) result = await doTimerCmd(type, a);
  } catch (e) { log('request error:', e.message); }
  seen.set(d, { seq, result, at: Date.now() });
  sendLine(`AK ${d} ${seq} ${result}`);
  const what = type === T_TCMD ? `timer: ${['?', 'start', 'stop', 'extend', 'next speaker'][a] || a}` : type === T_TSET ? `timer: set ${a * 5}s` : type === T_VOTE ? `vote ${VOTES[a] || a}` : type === T_CMD ? (a === 2 ? 'chair: close vote' : 'chair: start') : 'motion/second';
  log(`${d === TIMER_ID ? 'timer box' : 'district ' + d}: ${what} → result ${result}`);
  pushStatus(true);                                                    // tell every seat (and the timer box) right away
}

function onLine(line) {
  lastLineAt = Date.now();
  if (line === 'HB' || line === 'READY' || line[0] === '#') {
    if (line === 'READY') { log('✓ master ESP32 is up'); lastSent.clear(); }
    return;
  }
  const m = /^RX (\d+) (\d+) (\d+) (\d+)$/.exec(line);
  if (!m) return log('? ignoring serial line:', line.slice(0, 60));
  const [d, type, a, seq] = m.slice(1).map(Number);
  if (d !== TIMER_ID && (d < 1 || d > SEAT_COUNT)) return;
  onRequest(d, type, a, seq);
}

// ───────────────────────── housekeeping ─────────────────────────
setInterval(() => { pushStatus(false); }, 1000);
setInterval(() => { reportDevices(); }, 3000);
setInterval(() => {
  const now = Date.now();
  if (fd !== null && now - lastLineAt > 20000) { log('⚠ master ESP32 silent for 20s (no heartbeat)'); lastLineAt = now; }
  for (const [d, t] of online) {                                       // log device presence changes
    if (t !== 0 && now - t > 10000) { log(`${d === TIMER_ID ? 'timer box' : 'district ' + d}: device offline`); online.set(d, 0); }
  }
}, 5000);

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
log(`ESP-NOW bridge starting — server ${SERVER}${FIXED_PORT ? ', port ' + FIXED_PORT : ', auto-detecting port'}`);
openPort();
