#!/usr/bin/env node
/**
 * Dais — Council Meeting System - Server
 * Node.js only - zero dependencies
 * WebSocket server built from scratch using RFC 6455
 * Persistence via JSON file
 */

const http = require('node:http');
const fs   = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT      = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'council_data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// ─────────────────────────────────────────────
// DEFAULT STATE
// ─────────────────────────────────────────────
const DEFAULT_STATE = {
  org: {
    name: "Riverside City Council",
    abbr: "CC",
    tagline: "Meeting Management System",
    footerText: "Riverside City Council · Meeting Management System",
    citIntro: "Fill out the form below to add your name to the public comment queue. Select the agenda items you wish to speak about. You will be called when it is your turn.",
  },
  settings: {
    defaultSpeakerTime: 300,
    warnTime: 60,
    extTime: 120,
    maxDonationTime: 900,
    maxTotalWithDonation: 1200,
    espnowChannel:        1,          // radio channel for the voting boxes (1-13)
    espnowKey:            "",         // shared phrase for the voting boxes (generated on first run)
  },
  // A board is any body that holds meetings: City Council, Land Use, Board of Zoning Appeals...
  // Each has its own number of seats, its own members and its own rule for what makes a motion pass.
  boards: [
    {id:1, name:"City Council", seatCount:5, seatLabel:"District", chairCanMove:false, rule:{mode:"simple"}},
  ],
  users: [
    {id:1, name:"Margaret Chen",  role:"president", avatar:"MC", active:true, memberships:[{boardId:1, seat:5, role:"president"}]},
    {id:2, name:"David Okafor",   role:"secretary", avatar:"DO", active:true, memberships:[]},
    {id:3, name:"Sarah Kowalski", role:"member",    avatar:"SK", active:true, memberships:[{boardId:1, seat:1, role:"member"}]},
    {id:4, name:"James Rivera",   role:"member",    avatar:"JR", active:true, memberships:[{boardId:1, seat:2, role:"member"}]},
    {id:5, name:"Patricia Webb",  role:"member",    avatar:"PW", active:true, memberships:[{boardId:1, seat:3, role:"member"}]},
    {id:6, name:"Thomas Nguyen",  role:"member",    avatar:"TN", active:true, memberships:[{boardId:1, seat:4, role:"member"}]},
    {id:7, name:"System Admin",   role:"admin",     avatar:"SA", active:true, memberships:[]},
  ],
  rolePerms: {
    admin:     {dashboard:true, meetings:true, floor:true, comment:true, president:false, member:false, archive:true,  admin:true},
    secretary: {dashboard:true, meetings:true, floor:true, comment:true, president:false, member:false, archive:true,  admin:false},
    president: {dashboard:true, meetings:false,floor:false,comment:false,president:true,  member:true,  archive:false, admin:false},
    member:    {dashboard:false,meetings:false,floor:false,comment:false,president:false, member:true,  archive:false, admin:false},
  },
  meetings: [
    {
      id:1, boardId:1,
      title:"Regular Council Meeting — March 7, 2026",
      date:"2026-03-07", time:"18:00",
      location:"Council Chambers",
      status:"active", notes:"",
      agenda:[
        {id:1,title:"Call to Order",           type:"procedural",desc:"Opening of the regular council meeting.",                                        notes:"",status:"pending"},
        {id:2,title:"Approval of Minutes",     type:"action",    desc:"Review and approval of minutes from the February 21st regular meeting.",         notes:"",status:"pending"},
        {id:3,title:"Public Comment Period",   type:"public",    desc:"Citizens may address the council on any matter of city business.",               notes:"",status:"pending"},
        {id:4,title:"Ordinance 2026-14",       type:"action",    desc:"Amendment to zoning code for mixed-use development in the downtown corridor.",   notes:"Proposed by Planning Commission.",status:"pending"},
        {id:5,title:"Budget Resolution R03",   type:"action",    desc:"Supplemental appropriations for infrastructure repair fund.",                   notes:"",status:"pending"},
        {id:6,title:"Adjournment",             type:"procedural",desc:"Motion to adjourn the regular session.",                                         notes:"",status:"pending"},
      ]
    }
  ],
  speakers: [
    {id:1,name:"Robert Martinez",  topic:"Pothole repairs on Elm Street",         address:"123 Elm St", contact:"",agendaItems:[3],timeLimit:300,donatedTime:0,wantsToDonate:false,donateToName:"",donationConfirmed:false,status:"pending",addedBy:"citizen"},
    {id:2,name:"Linda Thompson",   topic:"Riverside Park expansion proposal",      address:"456 Oak Ave",contact:"",agendaItems:[3],timeLimit:300,donatedTime:0,wantsToDonate:false,donateToName:"",donationConfirmed:false,status:"pending",addedBy:"citizen"},
    {id:3,name:"Kevin O'Brien",    topic:"Street lighting concerns on Oak Ave",    address:"789 Oak Ave",contact:"",agendaItems:[3,4],timeLimit:300,donatedTime:0,wantsToDonate:false,donateToName:"",donationConfirmed:false,status:"pending",addedBy:"citizen"},
  ],
  // Live meeting session state
  session: {
    activeMeetingId:    1,
    currentAgendaItemId: null,
    phase:              "idle",   // idle | motion | voting | public_comment | discussion
    motion:             {madeBy:null, secondBy:null},
    votes:              {},
    votingOpen:         false,
    voteResult:         null,
    deferralMode:       false,
    deferralDate:       '',
    deferralMemo:       '',
    actingChairSeat:    null,     // seat number presiding in place of the president, or null
    currentSpeakerIdx:  null,
    speakerSec:         0,
    speakerMax:         300,
    speakerRunning:     false,
    speakerExtended:    false,
  },
  archive: [],
};

// ─────────────────────────────────────────────
// PERSISTENCE
// ─────────────────────────────────────────────
// Older data files (one council, seats stored on each user) become a single "City Council" board.
function migrateBoards(st) {
  st.settings = st.settings || {};
  if (!Array.isArray(st.boards) || !st.boards.length) {
    const n = parseInt(st.settings.seatCount);
    st.boards = [{ id: 1, name: 'City Council', seatCount: n >= 1 && n <= 99 ? n : 5,
      seatLabel: String(st.settings.seatLabel || 'District').slice(0, 20),
      chairCanMove: !!st.settings.chairCanMove, rule: { mode: 'simple' } }];
  }
  const first = st.boards[0].id;
  (st.users || []).forEach(u => {
    if (!Array.isArray(u.memberships)) {
      u.memberships = [];
      if (u.role === 'member' || u.role === 'president') u.memberships.push({ boardId: first, seat: u.district || null, role: u.role });
    }
    delete u.district;
  });
  (st.meetings || []).forEach(m => { if (!m.boardId) m.boardId = first; });
  (st.archive || []).forEach(a => { if (!a.boardId) { a.boardId = first; a.boardName = st.boards[0].name; } });
  ['seatCount', 'seatLabel', 'chairCanMove'].forEach(k => { delete st.settings[k]; });
  return st;
}

function loadState() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const saved = migrateBoards(JSON.parse(raw));
      // Deep merge to pick up any new default keys
      return deepMerge(JSON.parse(JSON.stringify(DEFAULT_STATE)), saved);
    }
  } catch(e) {
    console.error('Failed to load state, using defaults:', e.message);
  }
  return JSON.parse(JSON.stringify(DEFAULT_STATE));
}

function ensureDeviceKey() {
  const k = STATE.settings.espnowKey;
  if (!k || !/^[A-Za-z0-9._-]{3,24}$/.test(k)) {
    STATE.settings.espnowKey = 'council-' + crypto.randomBytes(4).toString('hex');
    return true;
  }
  return false;
}

function saveState() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(STATE, null, 2));
  } catch(e) {
    console.error('Failed to save state:', e.message);
  }
}

function deepMerge(target, source) {
  for (const key of Object.keys(source)) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      if (!target[key] || typeof target[key] !== 'object') target[key] = {};
      deepMerge(target[key], source[key]);
    } else {
      target[key] = source[key];
    }
  }
  return target;
}

let STATE = loadState();
if (ensureDeviceKey()) { try { saveState(); } catch (e) {} }
let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveState, 300);
}

// ─────────────────────────────────────────────
// WEBSOCKET SERVER (RFC 6455, zero deps)
// ─────────────────────────────────────────────
const wsClients = new Set();

function wsHandshake(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
}

function wsDecode(buf) {
  if (buf.length < 2) return null;
  const fin    = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len      = buf[1] & 0x7f;
  let offset   = 2;
  if (len === 126) { len = buf.readUInt16BE(2); offset = 4; }
  else if (len === 127) { len = Number(buf.readBigUInt64BE(2)); offset = 10; }
  if (buf.length < offset + (masked ? 4 : 0) + len) return null;
  let payload;
  if (masked) {
    const mask = buf.slice(offset, offset + 4); offset += 4;
    payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = buf[offset + i] ^ mask[i % 4];
  } else {
    payload = buf.slice(offset, offset + len);
  }
  return { opcode, payload: payload.toString('utf8') };
}

function wsEncode(data) {
  const payload = Buffer.from(data, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function wsPing(socket) {
  try { socket.write(Buffer.from([0x89, 0x00])); } catch(e) {}
}

function broadcast(msg, excludeSocket = null) {
  const frame = wsEncode(JSON.stringify(msg));
  for (const { socket } of wsClients) {
    if (socket !== excludeSocket && !socket.destroyed) {
      try { socket.write(frame); } catch(e) {}
    }
  }
}

function broadcastAll(msg) { broadcast(msg, null); }

// ─────────────────────────────────────────────
// MIME TYPES
// ─────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json',
  '.ico':  'image/x-icon',
  '.png':  'image/png',
  '.svg':  'image/svg+xml',
  '.pdf':  'application/pdf',
  '.bin':  'application/octet-stream',
  '.txt':  'text/plain; charset=utf-8',
  '.map':  'application/json',
  '.woff2':'font/woff2',
};

// ─────────────────────────────────────────────
// HTTP SERVER
// ─────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;

  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // ── API routes ──────────────────────────────
  if (pathname.startsWith('/api/')) {
    handleAPI(req, res, pathname, url);
    return;
  }

  // ── /display shortcut — redirect to kiosk TV mode ─────────────
  // Anyone can bookmark http://<pi-ip>:3000/display on a laptop
  // and it opens the full-screen public display directly.
  if (pathname === '/display' || pathname === '/tv') {
    res.writeHead(302, { Location: `/?kiosk=tv` });
    res.end();
    return;
  }

  // ── Captive portal detection ─────────────────────────────────────────
  // Every OS probes a specific URL when joining WiFi to detect a captive
  // portal. We catch all of them and redirect to the app. This is what
  // triggers the automatic browser pop-up on phones and tablets.
  const PORTAL_PROBES = [
    '/generate_204', '/gen_204',                        // Android / Chrome
    '/hotspot-detect.html', '/library/test/success.html', // Apple iOS / macOS
    '/success.txt', '/connecttest.txt',                  // Apple
    '/ncsi.txt', '/redirect',                            // Windows
    '/canonical.html',                                   // Firefox
    '/captive-portal', '/portal',                        // Generic
  ];
  const isProbe = PORTAL_PROBES.some(p => pathname === p || pathname.startsWith(p));
  const hostHeader = (req.headers.host || '').split(':')[0];
  const isLocalHost = ['192.168.4.1','127.0.0.1','localhost','council.local'].includes(hostHeader)
    || hostHeader.startsWith('192.168.');

  // Redirect to the app if:
  //   - it's a known captive-portal probe URL, OR
  //   - the device is trying to reach an external domain (e.g. google.com)
  //     which resolves here because of the DNS catch-all in dnsmasq
  if (isProbe || (!isLocalHost && !pathname.startsWith('/api/'))) {
    res.writeHead(302, { 'Location': `http://192.168.4.1:${PORT}/`, 'Cache-Control': 'no-cache' });
    res.end();
    return;
  }

  // ── Static files ────────────────────────────
  let rel = pathname === '/' ? '/index.html' : pathname;
  try { rel = decodeURIComponent(rel); } catch (e) { res.writeHead(400); res.end('Bad request'); return; }
  const filePath = path.join(PUBLIC_DIR, rel);
  const ext = path.extname(filePath).toLowerCase();
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); res.end('Forbidden'); return; }
  let isFile = false;
  try { isFile = fs.statSync(filePath).isFile(); } catch (e) {}
  if (isFile) {
    const h = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    if (rel.startsWith('/firmware/')) h['Cache-Control'] = 'no-cache';
    res.writeHead(200, h);
    fs.createReadStream(filePath).pipe(res);
  } else if (ext && ext !== '.html') {
    // A missing file with an extension is a real 404 (never answer a firmware/.js request with the web page)
    res.writeHead(404); res.end('Not found');
  } else {
    // SPA fallback
    const index = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(index)) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      fs.createReadStream(index).pipe(res);
    } else {
      res.writeHead(404); res.end('Not found');
    }
  }
});

// ─────────────────────────────────────────────
// API HANDLER
// ─────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try { resolve(JSON.parse(body)); }
      catch(e) { resolve({}); }
    });
  });
}

function json(res, data, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

// Live presence reported by the ESP-NOW bridge (memory only)
const DEVICES = { bridgeAt: 0, master: null, timer: null, seats: {} };

async function handleAPI(req, res, pathname, url) {
  const method = req.method;

  // GET /api/state — full state snapshot
  if (method === 'GET' && pathname === '/api/state') {
    return json(res, STATE);
  }

  // POST /api/action — all mutations come through here
  if (method === 'POST' && pathname === '/api/action') {
    const body = await readBody(req);
    const result = handleAction(body);
    scheduleSave();
    broadcastAll({ type: 'STATE_UPDATE', state: STATE });
    return json(res, result);
  }

  // GET /api/health
  if (method === 'GET' && pathname === '/api/health') {
    return json(res, { ok: true, clients: wsClients.size, uptime: process.uptime() });
  }

  // GET /api/seats — compact view the ESP-NOW bridge polls
  if (method === 'GET' && pathname === '/api/seats') {
    const ses = STATE.session, item = currentItem();
    const chair = chairUser();
    const seats = [];
    const board = activeBoard();
    for (let n = 1; n <= maxSeats(); n++) {            // every box that could exist on any board; seats beyond this board's size are simply empty
      const u = board && n <= board.seatCount ? seatUser(n) : null;
      seats.push({
        seat: n, userId: u ? u.id : null, name: u ? u.name : null, role: u ? activeMembership(u).role : null,
        vote: u ? (ses.votes[u.id] || null) : null,
        chair: !!(u && chair && chair.id === u.id),
        mover: !!(u && ses.motion.madeBy && ses.motion.madeBy.id === u.id),
      });
    }
    return json(res, {
      ok: true, seatCount: maxSeats(), boardSeatCount: board ? board.seatCount : 0,
      boardId: board ? board.id : null, boardName: board ? board.name : null, rule: board ? ruleText(board) : null,
      seatLabel: board ? board.seatLabel || 'District' : 'Seat',
      actingChairSeat: ses.actingChairSeat || null, chairCanMove: boardChairCanMove(),
      phase: ses.phase, votingOpen: !!ses.votingOpen, deferralMode: !!ses.deferralMode,
      hasMotion: !!ses.motion.madeBy, hasSecond: !!ses.motion.secondBy,
      item: item ? { id: item.id, type: item.type, status: item.status, title: item.title } : null,
      seats,
    });
  }

  // GET /api/timer — the public-comment speaker timer, for the ESP32 timer box (via the bridge)
  if (method === 'GET' && pathname === '/api/timer') {
    const ses = STATE.session, sp = STATE.speakers[ses.currentSpeakerIdx] || null;
    const waiting = STATE.speakers.filter(x => x.status === 'pending').length;
    return json(res, {
      ok: true, active: !!sp, name: sp ? sp.name : '', position: sp ? ses.currentSpeakerIdx + 1 : 0, speakers: STATE.speakers.length, waiting,
      secLeft: sp ? Math.max(0, ses.speakerSec) : 0, max: sp ? ses.speakerMax : 0, running: !!(sp && ses.speakerRunning),
      extended: !!(sp && ses.speakerExtended), warnTime: STATE.settings.warnTime, extTime: STATE.settings.extTime,
    });
  }

  // POST /api/devices/report — the bridge says which boxes it can hear
  if (method === 'POST' && pathname === '/api/devices/report') {
    const b = await readBody(req);
    const now = Date.now();
    DEVICES.bridgeAt = now;
    DEVICES.master = b.master ? { at: now, info: String(b.master).slice(0, 80) } : null;
    if (b.timer) DEVICES.timer = { at: now };
    if (b.seats && typeof b.seats === 'object') {
      for (const [k, v] of Object.entries(b.seats)) {
        const n = parseInt(k); if (!n) continue;
        DEVICES.seats[n] = { at: v ? now : (DEVICES.seats[n] ? DEVICES.seats[n].at : 0), online: !!v };
      }
    }
    return json(res, { ok: true });
  }

  // GET /api/devices — settings + live status for the Admin device wizard
  if (method === 'GET' && pathname === '/api/devices') {
    const now = Date.now();
    let firmware = null;
    try { firmware = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'firmware', 'manifest.json'), 'utf8')); } catch (e) {}
    const seats = [];
    for (let n = 1; n <= maxSeats(); n++) {
      const d = DEVICES.seats[n];
      seats.push({ seat: n, online: !!(d && d.online && now - d.at < 15000), lastSeen: d ? d.at : null });
    }
    return json(res, {
      ok: true,
      bridgeOnline: !!(DEVICES.bridgeAt && now - DEVICES.bridgeAt < 8000),
      masterOnline: !!(DEVICES.master && now - DEVICES.master.at < 8000),
      master: DEVICES.master ? DEVICES.master.info : null,
      timerOnline: !!(DEVICES.timer && now - DEVICES.timer.at < 15000),
      seatCount: maxSeats(), boards: STATE.boards.map(b => ({ id: b.id, name: b.name, seatCount: b.seatCount, seatLabel: b.seatLabel })),
      channel: STATE.settings.espnowChannel, key: STATE.settings.espnowKey,
      firmware, seats,
    });
  }

  // GET /api/pdf/live[/:meetingId] — meeting in progress (or any meeting by id), every item and how each vote went
  // GET /api/pdf/archive/:id     — an archived meeting
  const pdfMatch = pathname.match(/^\/api\/pdf\/(live|archive)(?:\/(\d+))?$/);
  if (method === 'GET' && pdfMatch) {
    try {
      const pdfLib = require('./pdf');
      let rec;
      if (pdfMatch[1] === 'archive') {
        rec = (STATE.archive || []).find(a => String(a.id) === pdfMatch[2]);
      } else {
        const mid = pdfMatch[2] ? parseInt(pdfMatch[2]) : STATE.session.activeMeetingId;
        const m = STATE.meetings.find(x => x.id === mid);
        if (m) {
          const isActive = m.id === STATE.session.activeMeetingId;
          rec = Object.assign({}, m, boardRecordInfo(boardById(m.boardId) || STATE.boards[0]), { speakers: isActive ? STATE.speakers : (m.speakers || []),
            users: STATE.users, presidedBy: isActive && chairUser() ? chairUser().name : null, actingChair: isActive && !!STATE.session.actingChairSeat, live: true });
        }
      }
      if (!rec) return json(res, { ok:false, error: 'Meeting not found' }, 404);
      const buf = pdfLib.buildMeetingPdf(rec, STATE);
      const name = (String(rec.title || 'meeting').replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-') || 'meeting') + '-' + String(rec.date || 'minutes').replace(/[^0-9A-Za-z-]/g, '') + '.pdf';
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': buf.length,
        'Content-Disposition': 'attachment; filename="' + name + '"' });
      return res.end(buf);
    } catch (e) {
      console.error('PDF ERROR:', e.stack || e);
      return json(res, { ok:false, error: 'PDF failed: ' + e.message }, 500);
    }
  }

  // GET /api/district/:n — ESP32 looks up who sits in this district seat
  const districtMatch = pathname.match(/^\/api\/district\/(\d+)$/);
  if (method === 'GET' && districtMatch) {
    const distNum = parseInt(districtMatch[1]);
    const user = distNum >= 1 && distNum <= seatCount() ? seatUser(distNum) : null;
    if (!user) return json(res, {ok:false, error:'No active member for district '+distNum}, 404);
    return json(res, {
      ok:true, district:distNum, userId:user.id, name:user.name, role:activeMembership(user).role, board:(activeBoard()||{}).name,
      chair: !!(chairUser() && chairUser().id === user.id),
      phase:STATE.session.phase, votingOpen:STATE.session.votingOpen,
      myVote:STATE.session.votes[user.id]||null,
    });
  }

  // POST /api/district/:n/vote — ESP32 casts a vote for this district seat
  const distVoteMatch = pathname.match(/^\/api\/district\/(\d+)\/vote$/);
  if (method === 'POST' && distVoteMatch) {
    const distNum = parseInt(distVoteMatch[1]);
    const user = distNum >= 1 && distNum <= seatCount() ? seatUser(distNum) : null;
    if (!user) return json(res, {ok:false, error:'No active member for district '+distNum}, 404);
    let body='';
    req.on('data', d => { body+=d; });
    req.on('end', () => {
      try {
        const { vote } = JSON.parse(body);
        if (!['yes','no','abstain'].includes(vote)) return json(res, {ok:false, error:'vote must be yes, no, or abstain'}, 400);
        if (!STATE.session.votingOpen) return json(res, {ok:false, error:'Voting is not open'}, 409);
        STATE.session.votes[user.id] = vote;
        scheduleSave();
        broadcastAll({ type: 'STATE_UPDATE', state: STATE });
        return json(res, {ok:true, userId:user.id, name:user.name, district:distNum, vote});
      } catch(e) {
        if (e instanceof SyntaxError) return json(res, {ok:false, error:'Invalid JSON'}, 400);
        console.error('DISTRICT VOTE ERROR:', e.stack || e);
        return json(res, {ok:false, error:'Server error: ' + e.message}, 500);
      }
    });
    return;
  }

  return json(res, { error: 'Not found' }, 404);
}

// ─────────────────────────────────────────────
// ACTION HANDLERS — all state mutations
// ─────────────────────────────────────────────
// The agenda item the meeting is currently on (server-side twin of the frontend helper).
function currentItem() {
  const m = STATE.meetings.find(x => x.id === STATE.session.activeMeetingId);
  return m ? (m.agenda.find(a => a.id === STATE.session.currentAgendaItemId) || null) : null;
}

// ── boards, seats, chair, vote history ───────────────────────────────────
// "Active board" = the board that owns the meeting being run right now.
const boardById = id => STATE.boards.find(b => b.id === id) || null;
function activeMeeting() { return STATE.meetings.find(m => m.id === STATE.session.activeMeetingId) || null; }
function activeBoard() { const m = activeMeeting(); return m ? (boardById(m.boardId) || STATE.boards[0] || null) : null; }
function maxSeats() { return Math.max(1, ...STATE.boards.map(b => parseInt(b.seatCount) || 5)); }
function seatCount() { const b = activeBoard(); return b ? (parseInt(b.seatCount) || 5) : maxSeats(); }
const memberOf = (u, boardId) => (u.memberships || []).find(m => m.boardId === boardId) || null;
function activeMembership(u) { const b = activeBoard(); return b ? memberOf(u, b.id) : null; }
const isVoter = u => { const m = activeMembership(u); return u.active !== false && !!m && (m.role === 'member' || m.role === 'president'); };
function votingUsers() { return STATE.users.filter(isVoter); }
function seatUser(n) { return STATE.users.find(u => { const m = activeMembership(u); return m && m.seat === n && isVoter(u); }) || null; }
function boardChairCanMove() { const b = activeBoard(); return !!(b && b.chairCanMove); }
// The chair is whoever sits in the acting-chair seat, otherwise the board's president.
function chairUser() {
  const seat = STATE.session.actingChairSeat;
  if (seat) { const u = seatUser(seat); if (u) return u; }
  return STATE.users.find(u => { const m = activeMembership(u); return u.active !== false && m && m.role === 'president'; }) || null;
}
function snapshotVoters() {
  const votes = STATE.session.votes || {};
  return votingUsers().map(u => { const m = activeMembership(u); return { id: u.id, name: u.name, seat: m.seat || null, role: m.role, vote: votes[u.id] || null }; });
}
// ── pass rules ──
function cleanRule(r) {
  r = r || {};
  const mode = ['simple', 'members_majority', 'fraction', 'count'].includes(r.mode) ? r.mode : 'simple';
  if (mode === 'fraction') {
    const f = Number(r.fraction);
    if (!(f > 0.5 && f <= 1)) return { error: 'Required share must be above 50% and up to 100%' };
    const basis = ['cast', 'present', 'members'].includes(r.basis) ? r.basis : 'cast';
    return { rule: { mode, fraction: Math.round(f * 10000) / 10000, basis } };
  }
  if (mode === 'count') {
    const c = parseInt(r.count);
    if (!(c >= 1 && c <= 99)) return { error: 'Required number of For votes must be 1-99' };
    return { rule: { mode, count: c } };
  }
  return { rule: { mode } };
}
function evalRule(board, yes, no, abs, members) {
  const r = (board && board.rule) || { mode: 'simple' };
  if (r.mode === 'members_majority') return yes * 2 > members;
  if (r.mode === 'count') return yes >= r.count;
  if (r.mode === 'fraction') {
    const base = r.basis === 'members' ? members : r.basis === 'present' ? yes + no + abs : yes + no;
    return base > 0 && yes >= Math.ceil(r.fraction * base - 1e-9) && yes > no;
  }
  return yes > no;
}
function ruleText(board) {
  const r = (board && board.rule) || { mode: 'simple' };
  const pct = f => { const p = Math.round(f * 1000) / 10; return Math.abs(f - 2/3) < 0.002 ? 'Two-thirds' : Math.abs(f - 3/4) < 0.002 ? 'Three-fourths' : p + '%'; };
  if (r.mode === 'members_majority') return 'Majority of all members (more than half of the board)';
  if (r.mode === 'count') return 'At least ' + r.count + ' For votes';
  if (r.mode === 'fraction') return pct(r.fraction) + ' of ' + (r.basis === 'members' ? 'all members of the board' : r.basis === 'present' ? 'members voting (abstentions count)' : 'votes cast (abstentions not counted)');
  return 'Simple majority (more For than Against)';
}
// Members of a board right now, independent of which meeting is active (for archives and PDFs).
function boardMembersSnapshot(board) {
  const out = [];
  STATE.users.filter(u => u.active !== false).forEach(u => {
    const m = board ? memberOf(u, board.id) : null;
    if (m && (m.role === 'member' || m.role === 'president')) out.push({ id: u.id, name: u.name, role: m.role, seat: m.seat || null });
    else if (u.role === 'secretary') out.push({ id: u.id, name: u.name, role: 'secretary', seat: null });
  });
  return out;
}
function boardRecordInfo(board) {
  return { boardId: board ? board.id : null, boardName: board ? board.name : '', seatCount: board ? board.seatCount : 5,
    seatLabel: board ? board.seatLabel || 'District' : 'District', rule: ruleText(board), members: boardMembersSnapshot(board) };
}
// Check and normalise a user's board memberships. Returns {list} or {error}.
function sanitizeMemberships(user, list) {
  const out = [], seen = new Set();
  for (const m of (Array.isArray(list) ? list : [])) {
    const b = boardById(parseInt(m.boardId));
    if (!b || seen.has(b.id)) continue;
    seen.add(b.id);
    const role = m.role === 'president' ? 'president' : 'member';
    let seat = m.seat === null || m.seat === '' || m.seat === undefined ? null : parseInt(m.seat);
    if (seat !== null && !(seat >= 1 && seat <= b.seatCount)) return { error: 'Seat ' + m.seat + ' does not exist on ' + b.name + ' (1-' + b.seatCount + ')' };
    if (seat !== null) {
      const other = STATE.users.find(x => x.id !== user.id && x.active !== false && (memberOf(x, b.id) || {}).seat === seat);
      if (other) return { error: 'Seat ' + seat + ' on ' + b.name + ' is already held by ' + other.name };
    }
    out.push({ boardId: b.id, seat, role });
  }
  return { list: out };
}
// Keep every round of motion/voting on the agenda item so nothing is lost when the session is cleared.
function recordRound(item, extra) {
  const ses = STATE.session;
  const chair = chairUser();
  item.voteRounds = item.voteRounds || [];
  const round = Object.assign({
    n: item.voteRounds.length + 1,
    at: new Date().toLocaleString(),
    kind: ses.deferralMode ? 'deferral' : 'motion',
    deferredTo: ses.deferralMode ? ses.deferralDate : undefined,
    deferMemo: ses.deferralMode ? ses.deferralMemo : undefined,
    motionBy: ses.motion.madeBy ? ses.motion.madeBy.name : null,
    secondBy: ses.motion.secondBy ? ses.motion.secondBy.name : null,
    presidedBy: chair ? chair.name : null,
    actingChair: !!ses.actingChairSeat,
    rule: ruleText(activeBoard()),
    voters: snapshotVoters(),
  }, extra);
  item.voteRounds.push(round);
  return round;
}

// Moving to a different meeting (possibly a different board): drop anything left over from the last one.
function switchMeeting() {
  const ses = STATE.session;
  ses.actingChairSeat = null; ses.phase = 'idle'; ses.motion = { madeBy:null, secondBy:null };
  ses.votes = {}; ses.votingOpen = false; ses.voteResult = null;
  ses.deferralMode = false; ses.deferralDate = ''; ses.deferralMemo = '';
}

// Every action goes through here: an exception in one action is logged and reported back,
// instead of crashing the whole server (and losing the phase the meeting was in).
function handleAction(msg) {
  try {
    const r = runAction(msg || {});
    return r === undefined ? { ok: true } : r;     // actions that finish with 'break' return nothing
  } catch (e) {
    console.error('ACTION ERROR [' + (msg && msg.action) + ']:', e.stack || e);
    return { ok: false, error: 'Server error: ' + e.message };
  }
}

// Older action handlers call save(); the real debounced writer is scheduleSave().
function save() { scheduleSave(); }

process.on('uncaughtException', e => console.error('UNCAUGHT:', e.stack || e));
process.on('unhandledRejection', e => console.error('UNHANDLED REJECTION:', e && e.stack || e));

function runAction({ action, payload = {} }) {
  const S = STATE;
  const ses = S.session;

  switch (action) {

    // ── ORG / SETTINGS ─────────────────────────
    case 'SAVE_ORG':
      Object.assign(S.org, payload);
      return { ok: true };

    case 'SAVE_SETTINGS': {
      const p = Object.assign({}, payload);
      ['seatCount', 'seatLabel', 'chairCanMove'].forEach(k => delete p[k]);   // these belong to a board now (SAVE_BOARD)
      if (p.espnowChannel !== undefined) {
        const c = parseInt(p.espnowChannel);
        if (!(c >= 1 && c <= 13)) return { ok:false, error:'Radio channel must be 1-13' };
        p.espnowChannel = c;
      }
      if (p.espnowKey !== undefined) {
        const k = String(p.espnowKey).trim();
        if (!/^[A-Za-z0-9._-]{3,24}$/.test(k)) return { ok:false, error:'Device key must be 3-24 letters, numbers, dots, dashes or underscores' };
        p.espnowKey = k;
      }
      Object.assign(S.settings, p);
      return { ok: true };
    }

    // ── BOARDS ─────────────────────────────────
    case 'ADD_BOARD': {
      const name = String(payload.name || '').trim().slice(0, 60);
      if (!name) return { ok:false, error:'Give the board a name' };
      if (S.boards.some(b => b.name.toLowerCase() === name.toLowerCase())) return { ok:false, error:'A board with that name already exists' };
      const n = payload.seatCount === undefined ? 5 : parseInt(payload.seatCount);
      if (!(n >= 1 && n <= 99)) return { ok:false, error:'Seat count must be between 1 and 99' };
      const rule = cleanRule(payload.rule); if (rule.error) return { ok:false, error: rule.error };
      const board = { id: Math.max(0, ...S.boards.map(b => b.id)) + 1, name, seatCount: n,
        seatLabel: String(payload.seatLabel || 'Seat').trim().slice(0, 20) || 'Seat', chairCanMove: !!payload.chairCanMove, rule: rule.rule };
      S.boards.push(board);
      return { ok: true, board };
    }
    case 'SAVE_BOARD': {
      const b = boardById(parseInt(payload.id));
      if (!b) return { ok:false, error:'Board not found' };
      const upd = {}, unseated = [];
      if (payload.name !== undefined) {
        const name = String(payload.name).trim().slice(0, 60);
        if (!name) return { ok:false, error:'Give the board a name' };
        if (S.boards.some(x => x.id !== b.id && x.name.toLowerCase() === name.toLowerCase())) return { ok:false, error:'A board with that name already exists' };
        upd.name = name;
      }
      if (payload.seatLabel !== undefined) upd.seatLabel = String(payload.seatLabel).trim().slice(0, 20) || 'Seat';
      if (payload.chairCanMove !== undefined) upd.chairCanMove = !!payload.chairCanMove;
      if (payload.rule !== undefined) { const r = cleanRule(payload.rule); if (r.error) return { ok:false, error: r.error }; upd.rule = r.rule; }
      if (payload.seatCount !== undefined) {
        const n = parseInt(payload.seatCount);
        if (!(n >= 1 && n <= 99)) return { ok:false, error:'Seat count must be between 1 and 99' };
        upd.seatCount = n;
        S.users.forEach(u => { const m = memberOf(u, b.id); if (m && m.seat && m.seat > n) { unseated.push(u.name); m.seat = null; } });
        if (activeBoard() && activeBoard().id === b.id && ses.actingChairSeat && ses.actingChairSeat > n) ses.actingChairSeat = null;
      }
      Object.assign(b, upd);
      return { ok: true, unseated };
    }
    case 'DELETE_BOARD': {
      const id = parseInt(payload.id);
      if (!boardById(id)) return { ok:false, error:'Board not found' };
      if (S.boards.length < 2) return { ok:false, error:'At least one board is required' };
      if (S.meetings.some(m => m.boardId === id) || S.archive.some(a => a.boardId === id)) return { ok:false, error:'This board still has meetings or archived records. Delete or move those first.' };
      S.boards = S.boards.filter(b => b.id !== id);
      S.users.forEach(u => { u.memberships = (u.memberships || []).filter(m => m.boardId !== id); });
      return { ok: true };
    }

    // ── SEATS & CHAIR ──────────────────────────
    case 'SET_SEAT': {
      const board = payload.boardId ? boardById(parseInt(payload.boardId)) : (activeBoard() || S.boards[0]);
      if (!board) return { ok:false, error:'Board not found' };
      const n = parseInt(payload.seat);
      if (!(n >= 1 && n <= board.seatCount)) return { ok:false, error:'Seat out of range' };
      const clearSeat = (except) => S.users.forEach(x => { const m = memberOf(x, board.id); if (m && m.seat === n && x.id !== except) m.seat = null; });
      if (payload.userId === null || payload.userId === '' || payload.userId === undefined) {
        clearSeat(null);
        if (activeBoard() && activeBoard().id === board.id && ses.actingChairSeat === n) ses.actingChairSeat = null;
        return { ok: true };
      }
      const u = S.users.find(x => x.id === payload.userId);
      if (!u) return { ok:false, error:'User not found' };
      if (u.role !== 'member' && u.role !== 'president') return { ok:false, error:'Only council members and the president hold seats' };
      clearSeat(u.id);
      let m = memberOf(u, board.id);
      if (!m) { m = { boardId: board.id, seat: null, role: u.role === 'president' ? 'president' : 'member' }; u.memberships = (u.memberships || []).concat([m]); }
      m.seat = n;
      return { ok: true };
    }
    case 'SET_MEMBERSHIPS': {
      const u = S.users.find(x => x.id === payload.userId);
      if (!u) return { ok:false, error:'User not found' };
      const r = sanitizeMemberships(u, payload.memberships);
      if (r.error) return { ok:false, error:r.error };
      u.memberships = r.list;
      return { ok: true };
    }

    case 'SET_ACTING_CHAIR': {
      if (payload.seat === null || payload.seat === '' || payload.seat === undefined) { ses.actingChairSeat = null; return { ok: true }; }
      if (!activeBoard()) return { ok:false, error:'No meeting is in progress' };
      const n = parseInt(payload.seat);
      if (!(n >= 1 && n <= seatCount())) return { ok:false, error:'Seat out of range' };
      if (!seatUser(n)) return { ok:false, error:'No active member is assigned to seat ' + n };
      ses.actingChairSeat = n;
      return { ok: true };
    }

    // Secretary: wipe the motion, second and votes once they have been recorded.
    // The round is saved on the agenda item first, so the minutes and PDF keep it.
    case 'CLEAR_MOTION_AND_VOTES': {
      const item = currentItem();
      const hadVotes = Object.keys(ses.votes || {}).length > 0;
      if (!ses.motion.madeBy && !ses.motion.secondBy && !hadVotes && !ses.voteResult) return { ok:false, error:'Nothing to clear' };
      if (item && !ses.voteResult && (ses.motion.madeBy || hadVotes)) {
        const vs = Object.entries(ses.votes).filter(([uid]) => votingUsers().some(u => u.id === parseInt(uid))).map(([, v]) => v);
        recordRound(item, { outcome: 'cleared', yes: vs.filter(v => v === 'yes').length, no: vs.filter(v => v === 'no').length,
                            abs: vs.filter(v => v === 'abstain').length, passed: false });
      }
      ses.phase = 'idle';
      ses.motion = { madeBy:null, secondBy:null };
      ses.votes = {};
      ses.votingOpen = false;
      ses.voteResult = null;
      ses.deferralMode = false; ses.deferralDate = ''; ses.deferralMemo = '';
      return { ok: true };
    }

    case 'SAVE_ROLE_PERMS':
      Object.assign(S.rolePerms, payload);
      return { ok: true };

    // ── USERS ──────────────────────────────────
    case 'ADD_USER': {
      const av = payload.name.split(' ').map(w=>w[0]).join('').substring(0,2).toUpperCase();
      const user = { id: Date.now(), name: payload.name, role: payload.role, avatar: av, active: payload.active !== false, memberships: [] };
      let ms = payload.memberships;
      if (!ms && payload.district) { const b = activeBoard() || S.boards[0]; ms = [{ boardId: b.id, seat: payload.district, role: payload.role === 'president' ? 'president' : 'member' }]; }   // older callers
      if (ms) { const r = sanitizeMemberships(user, ms); if (r.error) return { ok:false, error:r.error }; user.memberships = r.list; }
      S.users.push(user);
      return { ok: true, user };
    }
    case 'REMOVE_USER':
      S.users = S.users.filter(u => u.id !== payload.id);
      return { ok: true };

    case 'UPDATE_USER': {
      const u = S.users.find(x => x.id === payload.id);
      if (!u) return { ok: true };
      const p = Object.assign({}, payload);
      delete p.memberships; delete p.district;
      let ms = payload.memberships;
      if (!ms && payload.district !== undefined) {        // older callers: one seat on the active (or first) board
        const b = activeBoard() || S.boards[0];
        ms = (u.memberships || []).filter(m => m.boardId !== b.id);
        if (payload.district) ms.push({ boardId: b.id, seat: payload.district, role: (memberOf(u, b.id) || {}).role || (u.role === 'president' ? 'president' : 'member') });
      }
      if (ms) { const r = sanitizeMemberships(u, ms); if (r.error) return { ok:false, error:r.error }; u.memberships = r.list; }
      Object.assign(u, p);
      return { ok: true };
    }

    // ── MEETINGS ───────────────────────────────
    case 'CREATE_MEETING': {
      const bid = boardById(parseInt(payload.boardId)) ? parseInt(payload.boardId) : S.boards[0].id;
      const m = { id: Date.now(), ...payload, boardId: bid, status:'scheduled', agenda:[] };
      S.meetings.push(m);
      return { ok: true, meeting: m };
    }
    case 'UPDATE_MEETING': {
      const m = S.meetings.find(x => x.id === payload.id);
      if (!m) return { ok: true };
      const p = Object.assign({}, payload);
      if (p.boardId !== undefined) { if (!boardById(parseInt(p.boardId)) || m.id === ses.activeMeetingId) delete p.boardId; else p.boardId = parseInt(p.boardId); }
      Object.assign(m, p);
      return { ok: true };
    }
    case 'DELETE_MEETING':
      S.meetings = S.meetings.filter(m => m.id !== payload.id);
      if (ses.activeMeetingId === payload.id) ses.activeMeetingId = S.meetings[0]?.id || null;
      return { ok: true };

    case 'SET_ACTIVE_MEETING':
      S.meetings.forEach(m => m.status = m.id === payload.id ? 'active' : m.status === 'active' ? 'scheduled' : m.status);
      if (ses.activeMeetingId !== payload.id) switchMeeting();
      ses.activeMeetingId = payload.id;
      return { ok: true };

    // ── AGENDA ITEMS ───────────────────────────
    case 'ADD_AGENDA_ITEM': {
      const m = S.meetings.find(x => x.id === payload.meetingId);
      if (!m) return { ok:false, error:'Meeting not found' };
      const item = { id: Date.now(), title:payload.title, presentedBy:payload.presentedBy||'', desc:payload.desc||'', type:payload.type||'procedural', notes:payload.notes||'', status:'pending' };
      m.agenda.push(item);
      return { ok: true, item };
    }
    case 'DELETE_AGENDA_ITEM': {
      const m = S.meetings.find(x => x.id === payload.meetingId);
      if (m) m.agenda = m.agenda.filter(a => a.id !== payload.itemId);
      return { ok: true };
    }
    case 'REORDER_AGENDA': {
      const m = S.meetings.find(x => x.id === payload.meetingId);
      if (m) m.agenda = payload.agenda;
      return { ok: true };
    }
    case 'IMPORT_AGENDA_ITEMS': {
      const m = S.meetings.find(x => x.id === payload.meetingId);
      if (!m) return { ok:false, error:'Meeting not found' };
      (payload.items||[]).forEach(item => {
        m.agenda.push({ id: Date.now() + Math.random(), title:item.title, desc:item.desc||'', type:item.type||'procedural', notes:item.notes||'', status:'pending' });
      });
      return { ok: true, count: payload.items.length };
    }

    // ── ACTIVATE ITEM ──────────────────────────
    case 'ACTIVATE_ITEM': {
      const m = S.meetings.find(x => x.id === payload.meetingId);
      if (!m) return { ok:false, error:'Meeting not found' };
      if (ses.activeMeetingId !== payload.meetingId) switchMeeting();
      ses.activeMeetingId = payload.meetingId;
      ses.currentAgendaItemId = payload.itemId;
      ses.phase = 'idle';
      ses.motion = { madeBy:null, secondBy:null };
      ses.votes = {};
      ses.votingOpen = false;
      ses.voteResult = null;
      m.agenda.forEach(a => { if(a.status==='active') a.status='pending'; });
      const item = m.agenda.find(a => a.id === payload.itemId);
      if (item && item.status === 'pending') item.status = 'active';
      return { ok: true };
    }
    case 'FAIL_ITEM': {
      // Item fails — no motion/second obtained, move on
      const failItem = currentItem();
      if (failItem) {
        failItem.status = 'failed';
        failItem.failReason = payload.reason || 'No motion and second obtained';
      }
      ses.phase = 'idle';
      ses.motion = { madeBy:null, secondBy:null };
      ses.votes = {};
      ses.votingOpen = false;
      ses.voteResult = null;
      ses.currentAgendaItemId = null;
      save();
      break;
    }

    case 'DEFER_ITEM': {
      // Motion to defer — stamp deferral info on item, mark as deferred
      const deferItem = currentItem();
      if (!deferItem) return { ok:false, error:'No active item' };
      deferItem.status = 'deferred';
      deferItem.deferredTo = payload.deferredTo || '';   // ISO date string or descriptive
      deferItem.deferMemo  = payload.memo || '';
      deferItem.deferMotionBy = ses.motion.madeBy?.name || null;
      deferItem.deferSecondBy = ses.motion.secondBy?.name || null;
      deferItem.deferVoteResult = ses.voteResult ? { ...ses.voteResult } : null;
      deferItem.deferVotes = { ...ses.votes };
      deferItem.deferredAt = new Date().toLocaleString();
      // Reset session
      ses.phase = 'idle';
      ses.motion = { madeBy:null, secondBy:null };
      ses.votes = {};
      ses.votingOpen = false;
      ses.voteResult = null;
      ses.currentAgendaItemId = null;
      return { ok: true };
    }

    case 'OPEN_DEFERRAL_MOTION': {
      // Start a motion specifically to defer — works exactly like OPEN_MOTION
      // but flags the session so members/TV know this is a deferral vote
      ses.phase = 'motion';
      ses.deferralMode = true;          // flag: this motion is to defer
      ses.deferralDate = payload.deferredTo || '';
      ses.deferralMemo = payload.memo || '';
      ses.motion = { madeBy:null, secondBy:null };
      return { ok: true };
    }
    case 'END_PUBLIC_COMMENT': {
      // Finish current speaker if any
      if (ses.currentSpeakerIdx !== null && S.speakers[ses.currentSpeakerIdx]) {
        const sp = S.speakers[ses.currentSpeakerIdx];
        if (sp.status !== 'done') {
          const allotted = sp.timeLimit + (sp.donatedTime||0) + (sp.extendedTime||0);
          sp.timeSpoken = allotted - ses.speakerSec;
          sp.status = 'done';
        }
      }
      // Mark all pending speakers as not called
      S.speakers.forEach(sp => { if (sp.status === 'pending') sp.status = 'not_called'; });
      // Stamp speaker list onto the current agenda item
      const pubItem = currentItem();
      if (pubItem) pubItem.speakers = JSON.parse(JSON.stringify(S.speakers));
      ses.currentSpeakerIdx = null;
      ses.speakerRunning = false;
      ses.phase = 'discussion';  // Distinct phase: public comment done, ready for vote
      return { ok: true };
    }

    case 'MARK_ITEM_DONE': {
      const m = S.meetings.find(x => x.id === ses.activeMeetingId);
      if (m) {
        const item = m.agenda.find(a => a.id === ses.currentAgendaItemId);
        if (item) {
          item.status = 'done';
          // Preserve motion/vote data if not already stamped by CLOSE_VOTING
          if (!item.motionBy && ses.motion.madeBy) item.motionBy = ses.motion.madeBy.name;
          if (!item.secondBy && ses.motion.secondBy) item.secondBy = ses.motion.secondBy.name;
          if (!item.motion && ses.motion.madeBy) item.motion = JSON.parse(JSON.stringify(ses.motion));
          if (!item.voteResult && ses.voteResult) item.voteResult = { ...ses.voteResult };
          if (!item.votes && Object.keys(ses.votes).length) item.votes = { ...ses.votes };
        }
      }
      ses.phase = 'idle';
      ses.motion = { madeBy:null, secondBy:null };
      ses.votes = {};
      ses.votingOpen = false;
      ses.voteResult = null;
      ses.deferralMode = false;
      ses.deferralDate = '';
      ses.deferralMemo = '';
      return { ok: true };
    }

    // ── MOTION ─────────────────────────────────
    case 'OPEN_MOTION':
      ses.phase = 'motion';
      ses.motion = { madeBy:null, secondBy:null };
      return { ok: true };

    case 'MAKE_MOTION': {
      if (ses.phase !== 'motion') return { ok:false, error:'Not in motion phase' };
      const u = S.users.find(x => x.id === payload.userId);
      if (!u) return { ok:false, error:'User not found' };
      if (!boardChairCanMove() && chairUser() && chairUser().id === u.id) return { ok:false, error:'The chair presides and cannot make or second motions' };
      if (ses.motion.secondBy?.id === payload.userId) return { ok:false, error:'Already seconded' };
      ses.motion.madeBy = { id:u.id, name:u.name };
      return { ok: true };
    }
    case 'SECOND_MOTION': {
      if (ses.phase !== 'motion') return { ok:false, error:'Not in motion phase' };
      const u = S.users.find(x => x.id === payload.userId);
      if (!u) return { ok:false, error:'User not found' };
      if (!boardChairCanMove() && chairUser() && chairUser().id === u.id) return { ok:false, error:'The chair presides and cannot make or second motions' };
      if (!ses.motion.madeBy) return { ok:false, error:'No motion to second' };
      if (ses.motion.madeBy.id === payload.userId) return { ok:false, error:'Cannot second own motion' };
      ses.motion.secondBy = { id:u.id, name:u.name };
      return { ok: true };
    }
    case 'RESET_MOTION':
      ses.motion = { madeBy:null, secondBy:null };
      return { ok: true };

    // ── VOTING ─────────────────────────────────
    case 'OPEN_VOTING':
      if (!ses.motion.madeBy || !ses.motion.secondBy) return { ok:false, error:'Motion and second required before voting' };
      // Accept from both idle and discussion phases
      ses.phase = 'voting';
      ses.votingOpen = true;
      ses.votes = {};
      ses.voteResult = null;
      return { ok: true };

    case 'CAST_VOTE':
      if (!ses.votingOpen) return { ok:false, error:'Voting not open' };
      { const vu = S.users.find(x => x.id === payload.userId); if (!vu || !isVoter(vu)) return { ok:false, error:'Not a voting member of this board' }; }
      ses.votes[payload.userId] = payload.vote;
      return { ok: true };

    case 'CLOSE_VOTING': {
      ses.votingOpen = false;
      // Only count votes from currently active voting members
      const activeVoterIds = new Set(votingUsers().map(u => u.id));
      const activeVotes = Object.entries(ses.votes).filter(([uid]) => activeVoterIds.has(parseInt(uid))).map(([,v])=>v);
      const yes = activeVotes.filter(v=>v==='yes').length;
      const no  = activeVotes.filter(v=>v==='no').length;
      const abs = activeVotes.filter(v=>v==='abstain').length;
      const passedNow = evalRule(activeBoard(), yes, no, abs, votingUsers().length);
      ses.voteResult = { yes, no, abs, passed: passedNow, votes: {...ses.votes}, rule: ruleText(activeBoard()) };
      // Stamp the vote result onto the agenda item so it persists after session resets
      const votedItem = currentItem();
      if (votedItem) {
        votedItem.voteResult = { ...ses.voteResult };
        votedItem.votes = { ...ses.votes };
        votedItem.motionBy = ses.motion.madeBy?.name || null;
        votedItem.secondBy = ses.motion.secondBy?.name || null;
        votedItem.motion = JSON.parse(JSON.stringify(ses.motion));
        recordRound(votedItem, { outcome: ses.voteResult.passed ? 'passed' : 'failed', yes, no, abs, passed: ses.voteResult.passed });
      }
      save();
      return { ok: true, result: ses.voteResult };
    }

    // ── PUBLIC COMMENT ─────────────────────────
    case 'START_PUBLIC_COMMENT':
      ses.phase = 'public_comment';
      ses.currentSpeakerIdx = null;
      return { ok: true };

    case 'ADD_SPEAKER': {
      const sp = {
        id: Date.now(),
        name: payload.name,
        topic: payload.topic || '',
        address: payload.address || '',
        contact: payload.contact || '',
        agendaItems: payload.agendaItems || [],
        timeLimit: payload.timeLimit || S.settings.defaultSpeakerTime,
        donatedTime: 0,
        wantsToDonate: payload.wantsToDonate || false,
        donateToName: payload.donateToName || '',
        donationConfirmed: false,
        status: 'pending',
        addedBy: payload.addedBy || 'staff',
      };
      if (sp.wantsToDonate) {
        const firstPendingIdx = S.speakers.findIndex(s => s.status === 'pending');
        if (firstPendingIdx >= 0) S.speakers.splice(firstPendingIdx, 0, sp);
        else S.speakers.push(sp);
      } else {
        S.speakers.push(sp);
      }
      return { ok: true, speaker: sp };
    }
    case 'UPDATE_SPEAKER': {
      const { idx, updates } = payload;
      if (STATE.speakers[idx]) {
        STATE.speakers[idx] = { ...STATE.speakers[idx], ...updates };
        save();
      }
      break;
    }
    case 'UPDATE_AGENDA_ITEM': {
      const { meetingId, itemId, updates } = payload;
      const m = STATE.meetings.find(x => x.id === meetingId);
      if (m) {
        const item = m.agenda.find(a => a.id === itemId);
        if (item) { Object.assign(item, updates); save(); }
      }
      break;
    }
    case 'SKIP_SPEAKER': {
      // Mark current or specific speaker as skipped — they no longer wish to speak
      const skipIdx = payload.idx !== undefined ? payload.idx : ses.currentSpeakerIdx;
      if (skipIdx !== null && S.speakers[skipIdx]) {
        S.speakers[skipIdx].status = 'skipped';
        if (ses.currentSpeakerIdx === skipIdx) {
          ses.speakerRunning = false;
          ses.currentSpeakerIdx = null;
          ses.speakerSec = 0;
        }
        save();
      }
      break;
    }
    case 'REMOVE_SPEAKER': {
      const idx = payload.idx;
      S.speakers.splice(idx, 1);
      if (ses.currentSpeakerIdx === idx) ses.currentSpeakerIdx = null;
      else if (ses.currentSpeakerIdx > idx) ses.currentSpeakerIdx--;
      return { ok: true };
    }
    case 'SELECT_SPEAKER': {
      const sp = S.speakers[payload.idx];
      if (!sp) return { ok:false, error:'Speaker not found' };
      ses.currentSpeakerIdx = payload.idx;
      ses.speakerSec = sp.timeLimit + (sp.donatedTime || 0);
      ses.speakerMax = sp.timeLimit + (sp.donatedTime || 0);
      ses.speakerRunning = false;
      ses.speakerExtended = false;
      return { ok: true };
    }
    case 'START_SPEAKER_TIMER':
      ses.speakerRunning = true;
      return { ok: true };

    // Set the current speaker's remaining time to an exact number of seconds (secretary / timer box "override").
    case 'OVERRIDE_SPEAKER_TIMER': {
      const sp = S.speakers[ses.currentSpeakerIdx];
      if (!sp) return { ok:false, error:'No speaker is up' };
      const want = Math.round(Number(payload.seconds));
      if (!isFinite(want) || want < 0 || want > 3600) return { ok:false, error:'Time must be between 0 and 60 minutes' };
      const delta = want - ses.speakerSec;
      sp.extendedTime = (sp.extendedTime || 0) + delta;     // keeps "time spoken" arithmetic correct in the record
      ses.speakerMax = Math.max(1, (ses.speakerMax || 0) + delta);
      ses.speakerSec = want;
      if (want === 0) ses.speakerRunning = false;
      return { ok: true };
    }

    // Commands from the ESP32 timer box (through the bridge).  result: 0 ok, 5 nothing to do
    case 'TIMER_BOX': {
      const cmd = payload.cmd;
      const nextPending = () => S.speakers.findIndex((sp, i) => i > (ses.currentSpeakerIdx ?? -1) && sp.status === 'pending');
      const loadSpeaker = i => { const sp = S.speakers[i]; ses.currentSpeakerIdx = i; ses.speakerSec = ses.speakerMax = sp.timeLimit + (sp.donatedTime || 0); ses.speakerRunning = false; ses.speakerExtended = false; };
      const cur = S.speakers[ses.currentSpeakerIdx];
      if (cmd === 'start') {
        if (!cur) { const i = S.speakers.findIndex(sp => sp.status === 'pending'); if (i < 0) return { ok:true, result:5 }; loadSpeaker(i); }
        if (ses.speakerSec <= 0) return { ok:true, result:5 };
        if (ses.speakerRunning) return { ok:true, result:5 };
        ses.speakerRunning = true; return { ok:true, result:0 };
      }
      if (cmd === 'stop') { if (!cur || !ses.speakerRunning) return { ok:true, result:5 }; ses.speakerRunning = false; return { ok:true, result:0 }; }
      if (cmd === 'extend') {
        if (!cur) return { ok:true, result:5 };
        const add = S.settings.extTime || 120;
        ses.speakerSec += add; ses.speakerMax += add; cur.extendedTime = (cur.extendedTime || 0) + add; ses.speakerExtended = true;
        return { ok:true, result:0 };
      }
      if (cmd === 'next') {
        if (cur) { cur.timeSpoken = cur.timeLimit + (cur.donatedTime || 0) + (cur.extendedTime || 0) - ses.speakerSec; cur.status = 'done'; }
        const i = nextPending();
        if (i < 0) { ses.currentSpeakerIdx = null; ses.speakerRunning = false; ses.speakerSec = 0; ses.speakerMax = 0; return { ok:true, result: cur ? 0 : 5 }; }
        loadSpeaker(i); return { ok:true, result:0 };
      }
      if (cmd === 'set') {
        if (!cur) return { ok:true, result:5 };
        return runAction({ action: 'OVERRIDE_SPEAKER_TIMER', payload: { seconds: payload.seconds } }).ok === false ? { ok:true, result:1 } : { ok:true, result:0 };
      }
      return { ok:false, error:'Unknown timer command' };
    }

    case 'PAUSE_SPEAKER_TIMER':
      ses.speakerRunning = false;
      return { ok: true };

    case 'TICK_SPEAKER_TIMER':
      if (ses.speakerRunning && ses.speakerSec > 0) {
        ses.speakerSec--;
        if (ses.speakerSec <= 0) { ses.speakerSec = 0; ses.speakerRunning = false; }
      }
      return { ok: true };

    case 'EXTEND_SPEAKER': {
      const addSec = payload.seconds || S.settings.extTime;
      ses.speakerSec += addSec;
      const curSp = S.speakers[ses.currentSpeakerIdx];
      if (curSp) curSp.extendedTime = (curSp.extendedTime || 0) + addSec;
      ses.speakerMax += addSec;
      ses.speakerExtended = true;
      ses.speakerRunning = true;
      return { ok: true };
    }

    case 'DONE_SPEAKER': {
      // Mark current speaker done and record how long they actually spoke
      const idx = ses.currentSpeakerIdx;
      if (idx !== null && S.speakers[idx]) {
        const sp = S.speakers[idx];
        const allotted = sp.timeLimit + (sp.donatedTime || 0) + (sp.extendedTime || 0);
        sp.timeSpoken = allotted - ses.speakerSec;
        sp.status = 'done';
      }
      ses.currentSpeakerIdx = null;
      ses.speakerRunning = false;
      ses.speakerSec = 0;
      ses.speakerMax = 0;
      return { ok: true };
    }

    case 'NEXT_SPEAKER': {
      if (ses.currentSpeakerIdx !== null && S.speakers[ses.currentSpeakerIdx]) {
        const curSp = S.speakers[ses.currentSpeakerIdx];
        const allotted = curSp.timeLimit + (curSp.donatedTime || 0) + (curSp.extendedTime || 0);
        curSp.timeSpoken = allotted - ses.speakerSec;
        curSp.status = 'done';
      }
      const nextIdx = S.speakers.findIndex((sp,i) => i > (ses.currentSpeakerIdx ?? -1) && sp.status === 'pending');
      if (nextIdx === -1) {
        ses.currentSpeakerIdx = null;
        ses.speakerRunning = false;
      } else {
        const sp = S.speakers[nextIdx];
        ses.currentSpeakerIdx = nextIdx;
        ses.speakerSec = sp.timeLimit + (sp.donatedTime || 0);
        ses.speakerMax = sp.timeLimit + (sp.donatedTime || 0);
        ses.speakerRunning = false;
        ses.speakerExtended = false;
      }
      return { ok: true };
    }

    case 'CONFIRM_DONATION': {
      const donorIdx = payload.donorIdx;
      const recipientIdx = payload.recipientIdx;
      const donor = S.speakers[donorIdx];
      const recipient = S.speakers[recipientIdx];
      if (!donor || !recipient) return { ok:false, error:'Speaker not found' };
      const maxDonation = S.settings.maxDonationTime || 900;
      const maxTotal = S.settings.maxTotalWithDonation || 1200;
      const addSecs = Math.min(donor.timeLimit, maxDonation);
      const currentTotal = recipient.timeLimit + (recipient.donatedTime || 0);
      const actualAdded = Math.min(addSecs, maxTotal - currentTotal);
      recipient.donatedTime = (recipient.donatedTime || 0) + Math.max(0, actualAdded);
      donor.donationConfirmed = true;
      donor.donatedTo = recipient.name;
      donor.status = 'done';
      if (ses.currentSpeakerIdx === recipientIdx) {
        ses.speakerSec += Math.max(0, actualAdded);
        ses.speakerMax += Math.max(0, actualAdded);
      }
      // advance if donor was current
      if (ses.currentSpeakerIdx === donorIdx) {
        const nextIdx = S.speakers.findIndex((sp,i) => i > donorIdx && sp.status === 'pending');
        if (nextIdx !== -1) {
          const sp = S.speakers[nextIdx];
          ses.currentSpeakerIdx = nextIdx;
          ses.speakerSec = sp.timeLimit + (sp.donatedTime || 0);
          ses.speakerMax = sp.timeLimit + (sp.donatedTime || 0);
          ses.speakerRunning = false;
          ses.speakerExtended = false;
        } else {
          ses.currentSpeakerIdx = null;
          ses.speakerRunning = false;
        }
      }
      return { ok: true, actualAdded };
    }

    // ── ARCHIVE ────────────────────────────────
    case 'ARCHIVE_MEETING': {
      const m = S.meetings.find(x => x.id === ses.activeMeetingId);
      if (!m) return { ok:false, error:'No active meeting' };
      S.archive.push({
        id: Date.now(),
        title: m.title,
        date: m.date,
        time: m.time,
        location: m.location,
        archivedAt: new Date().toLocaleString(),
        agenda: JSON.parse(JSON.stringify(m.agenda)),
        speakers: JSON.parse(JSON.stringify(S.speakers)),
        users: JSON.parse(JSON.stringify(S.users)),
        voteResult: ses.voteResult,
        votes: {...ses.votes},
        motionBy: ses.motion.madeBy?.name,
        secondBy: ses.motion.secondBy?.name,
        motion: JSON.parse(JSON.stringify(ses.motion)),
        ...boardRecordInfo(activeBoard()),
        presidedBy: chairUser() ? chairUser().name : null,
        actingChair: !!ses.actingChairSeat,
      });
      m.status = 'completed';
      // Save speakers into the meeting record too (for per-meeting history)
      m.speakers = JSON.parse(JSON.stringify(S.speakers));
      // Clear the live speaker queue — they belong to history now
      S.speakers = [];
      ses.currentSpeakerIdx = null;
      ses.speakerRunning = false;
      ses.speakerSec = 0;
      ses.phase = 'idle';
      ses.motion = { madeBy:null, secondBy:null };
      ses.votes = {};
      ses.votingOpen = false;
      ses.voteResult = null;
      ses.actingChairSeat = null;
      save();
      return { ok: true };
    }
    case 'DELETE_ARCHIVE':
      S.archive = S.archive.filter(a => a.id !== payload.id);
      return { ok: true };

    // ── DATA OPS ───────────────────────────────
    case 'IMPORT_ALL':
      if (payload.org)       Object.assign(S.org, payload.org);
      if (payload.settings)  Object.assign(S.settings, payload.settings);
      if (payload.boards)    S.boards = payload.boards;
      if (payload.users)     S.users = payload.users;
      if (payload.meetings)  S.meetings = payload.meetings;
      if (payload.archive)   S.archive = payload.archive;
      if (payload.rolePerms) Object.assign(S.rolePerms, payload.rolePerms);
      migrateBoards(S);          // accepts exports made before boards existed
      return { ok: true };

    case 'RESET_DATA':
      Object.assign(STATE, JSON.parse(JSON.stringify(DEFAULT_STATE)));
      return { ok: true };

    default:
      return { ok: false, error: `Unknown action: ${action}` };
  }
}

// ─────────────────────────────────────────────
// WEBSOCKET UPGRADE
// ─────────────────────────────────────────────
server.on('upgrade', (req, socket, head) => {
  if (req.headers['upgrade']?.toLowerCase() !== 'websocket') {
    socket.destroy(); return;
  }
  wsHandshake(req, socket);
  const client = { socket, buffer: Buffer.alloc(0) };
  wsClients.add(client);

  // Send current state immediately on connect
  try {
    socket.write(wsEncode(JSON.stringify({ type: 'STATE_UPDATE', state: STATE })));
  } catch(e) {}

  socket.on('data', (data) => {
    client.buffer = Buffer.concat([client.buffer, data]);
    while (client.buffer.length >= 2) {
      // Calculate exact frame size from client.buffer (not from raw `data`)
      const b = client.buffer;
      const masked = (b[1] & 0x80) !== 0;
      let hdrLen = 2 + (masked ? 4 : 0);
      let payLen = b[1] & 0x7f;
      if (payLen === 126) { hdrLen += 2; if (b.length < hdrLen) break; payLen = b.readUInt16BE(2); }
      else if (payLen === 127) { hdrLen += 8; if (b.length < hdrLen) break; payLen = Number(b.readBigUInt64BE(2)); }
      const frameSize = hdrLen + payLen;
      if (b.length < frameSize) break; // wait for more data

      const frame = wsDecode(b);
      if (!frame) break;

      const opcode = frame.opcode;
      if (opcode === 0x8) { socket.destroy(); return; } // close
      if (opcode === 0x9) { try { socket.write(Buffer.from([0x8a, 0x00])); } catch(e) {} } // pong
      if (opcode === 0x1 || opcode === 0x2) { // text/binary
        try {
          const msg = JSON.parse(frame.payload);
          if (msg.type === 'ACTION') {
            handleAction(msg);
            scheduleSave();
            broadcastAll({ type: 'STATE_UPDATE', state: STATE });
          }
        } catch(e) { console.error('WS message error:', e.message); }
      }
      // Advance past exactly this frame using the size calculated from client.buffer
      client.buffer = client.buffer.slice(frameSize);
    }
  });

  socket.on('close', () => wsClients.delete(client));
  socket.on('error', () => { wsClients.delete(client); try { socket.destroy(); } catch(e) {} });
});

// ─────────────────────────────────────────────
// SERVER-SIDE TIMER TICK  (broadcasts every second)
// ─────────────────────────────────────────────
setInterval(() => {
  const ses = STATE.session;
  if (!ses.speakerRunning) return;
  if (ses.speakerSec <= 0) {
    ses.speakerSec = 0;
    ses.speakerRunning = false;
    scheduleSave();
    broadcastAll({ type: 'STATE_UPDATE', state: STATE });
    return;
  }
  ses.speakerSec--;
  // broadcast every second while timer runs
  broadcastAll({ type: 'STATE_UPDATE', state: STATE });
  if (ses.speakerSec % 30 === 0) scheduleSave(); // save every 30s during timer
}, 1000);

// Keepalive ping every 25s
setInterval(() => { for (const c of wsClients) wsPing(c.socket); }, 25000);

// ─────────────────────────────────────────────
// START
// ─────────────────────────────────────────────
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🏛  Dais — Council Meeting System`);
  console.log(`   Server running on port ${PORT}`);
  console.log(`\n   Open in browser:  http://localhost:${PORT}`);
  console.log(`   On local network: http://<your-ip>:${PORT}`);
  console.log(`   Data file:        ${DATA_FILE}`);
  console.log(`   Connected clients: 0\n`);
});

process.on('SIGINT', () => { saveState(); console.log('\nState saved. Goodbye.'); process.exit(0); });
process.on('SIGTERM', () => { saveState(); process.exit(0); });
