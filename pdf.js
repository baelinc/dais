'use strict';
// Zero-dependency PDF writer + meeting report builder (Helvetica standard fonts, no embedding needed).
const WIDTHS = {"H": [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584, 761, 556, 761, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 761, 611, 761, 761, 222, 222, 333, 333, 350, 556, 1000, 333, 1000, 500, 333, 944, 761, 500, 667, 278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611, 667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611, 556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278, 556, 556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500], "B": [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584, 761, 556, 761, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 761, 611, 761, 761, 278, 278, 500, 500, 350, 556, 1000, 333, 1000, 556, 333, 944, 761, 500, 667, 278, 333, 556, 556, 556, 556, 280, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 611, 556, 278, 333, 333, 365, 556, 834, 834, 834, 611, 722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611, 556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278, 611, 611, 611, 611, 611, 611, 611, 584, 611, 611, 611, 611, 611, 556, 611, 556]};

const CP1252 = { 0x20AC:128,0x201A:130,0x0192:131,0x201E:132,0x2026:133,0x2020:134,0x2021:135,0x02C6:136,0x2030:137,0x0160:138,
  0x2039:139,0x0152:140,0x017D:142,0x2018:145,0x2019:146,0x201C:147,0x201D:148,0x2022:149,0x2013:150,0x2014:151,0x02DC:152,
  0x2122:153,0x0161:154,0x203A:155,0x0153:156,0x017E:158,0x0178:159 };
function enc(str) {           // JS string -> cp1252 string (1 char = 1 byte)
  let o = '';
  for (const ch of String(str == null ? '' : str)) {
    const c = ch.codePointAt(0);
    if (c === 9) o += ' ';
    else if (c === 10 || c === 13) o += ' ';
    else if (c >= 32 && c < 127) o += ch;
    else if (c >= 160 && c <= 255) o += ch;
    else if (CP1252[c]) o += String.fromCharCode(CP1252[c]);
    else if (c === 0x2713 || c === 0x2714) o += 'Y';
    else if (c === 0x2717 || c === 0x2718) o += 'X';
    else o += '?';
  }
  return o;
}
function esc(s) { return s.replace(/[\\()]/g, m => '\\' + m); }

class Doc {
  constructor(opts) {
    this.W = 612; this.H = 792; this.M = 54; this.top = 62; this.bottom = 58;
    this.pages = []; this.title = opts.title || 'Document'; this.footerLeft = opts.footerLeft || '';
    this.newPage();
  }
  newPage() { this.cur = []; this.pages.push(this.cur); this.y = this.H - this.top; }
  width(s, size, bold) {
    const t = WIDTHS[bold ? 'B' : 'H']; let w = 0;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i) - 32; w += (t[c] != null ? t[c] : 556); }
    return w * size / 1000;
  }
  ensure(h) { if (this.y - h < this.bottom) this.newPage(); }
  raw(op) { this.cur.push(op); }
  _text(x, y, s, size, bold, gray) {
    this.raw((gray != null ? gray + ' g ' : '0 g ') + 'BT /' + (bold ? 'F2' : 'F1') + ' ' + size + ' Tf ' + x.toFixed(2) + ' ' + y.toFixed(2) + ' Td (' + esc(s) + ') Tj ET');
  }
  wrap(str, maxW, size, bold) {
    const out = [];
    for (const para of enc(str).split(/ {0,}\n/)) {
      const words = para.split(' ').filter(Boolean); let line = '';
      if (!words.length) { out.push(''); continue; }
      for (let w of words) {
        while (this.width(w, size, bold) > maxW) {       // very long token: hard split
          let k = w.length; while (k > 1 && this.width(w.slice(0, k), size, bold) > maxW) k--;
          if (line) { out.push(line); line = ''; }
          out.push(w.slice(0, k)); w = w.slice(k);
        }
        const t = line ? line + ' ' + w : w;
        if (this.width(t, size, bold) <= maxW) line = t; else { out.push(line); line = w; }
      }
      if (line) out.push(line);
    }
    return out;
  }
  para(str, o) {
    o = o || {}; const size = o.size || 10, lead = o.lead || size * 1.3, x = this.M + (o.indent || 0);
    const lines = this.wrap(str, this.W - this.M - x, size, o.bold);
    if (o.keep) this.ensure(Math.min(lines.length, o.keep) * lead);
    for (const ln of lines) { this.ensure(lead); this.y -= lead; this._text(x, this.y + size * 0.25, ln, size, o.bold, o.gray); }
    if (o.after) this.y -= o.after;
  }
  gap(h) { this.y -= h; }
  rule(gray, thick) {
    this.ensure(8); this.y -= 4;
    this.raw((gray != null ? gray : 0.6) + ' G ' + (thick || 0.6) + ' w ' + this.M + ' ' + this.y.toFixed(2) + ' m ' + (this.W - this.M) + ' ' + this.y.toFixed(2) + ' l S');
    this.y -= 4;
  }
  heading(str, size) {
    size = size || 13; this.ensure(size * 2.6); this.gap(6); this.para(str, { size, bold: true, after: 1 });
  }
  band(str) {       // grey banner for each agenda item
    const size = 11.5, h = 20; this.ensure(h + 60);
    this.gap(8);
    this.raw('0.88 g ' + this.M + ' ' + (this.y - h).toFixed(2) + ' ' + (this.W - 2 * this.M) + ' ' + h + ' re f');
    const lines = this.wrap(str, this.W - 2 * this.M - 12, size, true);
    this._text(this.M + 6, this.y - 14, lines[0] + (lines.length > 1 ? '...' : ''), size, true);
    this.y -= h + 4;
  }
  // columns: [{w, align?}] widths in points; rows: arrays of strings; header: array of strings
  table(cols, header, rows, o) {
    o = o || {}; const size = o.size || 9, pad = 4, lead = size * 1.25;
    const total = cols.reduce((a, c) => a + c.w, 0);
    const drawRow = (cells, bold, fill) => {
      const wrapped = cells.map((c, i) => this.wrap(c, cols[i].w - pad * 2, size, bold));
      const h = Math.max(...wrapped.map(l => l.length)) * lead + 4;
      this.ensure(h);
      if (fill != null) this.raw(fill + ' g ' + this.M + ' ' + (this.y - h).toFixed(2) + ' ' + total + ' ' + h.toFixed(2) + ' re f');
      let x = this.M;
      wrapped.forEach((ls, i) => {
        ls.forEach((ln, k) => {
          const w = this.width(ln, size, bold);
          const tx = cols[i].align === 'r' ? x + cols[i].w - pad - w : cols[i].align === 'c' ? x + (cols[i].w - w) / 2 : x + pad;
          this._text(tx, this.y - 2 - (k + 1) * lead + size * 0.25 + (lead - size) * 0.6, ln, size, bold || (cols[i].bold));
        });
        x += cols[i].w;
      });
      this.raw('0.8 G 0.4 w ' + this.M + ' ' + (this.y - h).toFixed(2) + ' m ' + (this.M + total) + ' ' + (this.y - h).toFixed(2) + ' l S');
      this.y -= h;
    };
    if (header) drawRow(header, true, 0.94);
    rows.forEach(r => drawRow(r, false, null));
    this.gap(o.after != null ? o.after : 6);
  }
  build() {
    const n = this.pages.length, objs = [];
    const add = s => { objs.push(s); return objs.length; };
    add('<< /Type /Catalog /Pages 2 0 R >>');             // 1
    add(null);                                             // 2 (pages, filled later)
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');       // 3
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');  // 4
    const kids = [];
    this.pages.forEach((ops, i) => {
      const foot = [];
      const f = '0.45 g BT /F1 8 Tf ' + this.M + ' 34 Td (' + esc(enc(this.footerLeft)) + ') Tj ET';
      const pg = 'Page ' + (i + 1) + ' of ' + n; const pw = this.width(pg, 8, false);
      const f2 = '0.45 g BT /F1 8 Tf ' + (this.W - this.M - pw).toFixed(2) + ' 34 Td (' + pg + ') Tj ET';
      const line = '0.8 G 0.5 w ' + this.M + ' 46 m ' + (this.W - this.M) + ' 46 l S';
      const content = ops.concat([line, f, f2]).join('\n');
      const cid = add('<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream');
      const pid = add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + this.W + ' ' + this.H + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ' + cid + ' 0 R >>');
      kids.push(pid + ' 0 R');
    });
    objs[1] = '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + n + ' >>';
    const infoId = add('<< /Title (' + esc(enc(this.title)) + ') /Producer (Dais) >>');
    let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'; const offs = [];
    objs.forEach((o, i) => { offs.push(out.length); out += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; });
    const xref = out.length;
    out += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n';
    offs.forEach(o => { out += String(o).padStart(10, '0') + ' 00000 n \n'; });
    out += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R /Info ' + infoId + ' 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
    return Buffer.from(out, 'latin1');
  }
}

// ── Meeting report ───────────────────────────────────────────────────────────
const fmtSec = s => { if (!s || s <= 0) return '0:00'; const m = Math.floor(s / 60), x = Math.round(s % 60); return m + ':' + (x < 10 ? '0' : '') + x; };
const voteWord = v => v === 'yes' ? 'FOR' : v === 'no' ? 'AGAINST' : v === 'abstain' ? 'ABSTAIN' : 'No vote';
const roleWord = r => r === 'president' ? 'President / Chair' : r === 'secretary' ? 'Secretary' : 'Member';
const statusWord = s => s === 'done' ? 'Completed' : s === 'failed' ? 'Failed' : s === 'deferred' ? 'Deferred' : s === 'active' ? 'In progress' : (s ? s[0].toUpperCase() + s.slice(1) : 'Pending');
const typeWord = t => t === 'action' ? 'Action item (vote required)' : t === 'public' ? 'Public comment period' : 'Procedural';

function tally(v) { return v.yes + ' For, ' + v.no + ' Against, ' + v.abs + ' Abstain'; }

function buildMeetingPdf(rec, STATE) {
  const label = (rec.seatLabel || (STATE.settings && STATE.settings.seatLabel) || 'District');
  const org = (STATE.org && STATE.org.name) || '';
  const d = new Doc({ title: (rec.title || 'Meeting') + ' - Minutes and Voting Record',
    footerLeft: 'Dais  |  ' + (org ? org + '  |  ' : '') + (rec.boardName ? rec.boardName + '  |  ' : '') + (rec.title || '') + '  |  Generated ' + new Date().toLocaleString('en-US') });
  // new records carry a per-board member list; older ones only have the user list with a district number
  const roster = (rec.members && rec.members.length ? rec.members : (rec.users || STATE.users || []).map(u => ({ id: u.id, name: u.name, role: u.role, seat: u.district || null, active: u.active })))
    .filter(u => u.active !== false);
  const users = roster;
  const voters = roster.filter(u => u.role === 'member' || u.role === 'president').map(u => ({ id: u.id, name: u.name, role: u.role, district: u.seat }));

  if (org) d.para(org + (rec.boardName ? '  -  ' + rec.boardName : ''), { size: 10, gray: 0.35 });
  d.para(rec.live ? 'MEETING VOTING RECORD (IN PROGRESS)' : 'OFFICIAL MINUTES AND VOTING RECORD', { size: 9, bold: true, gray: 0.35, after: 2 });
  d.para(rec.title || 'Council Meeting', { size: 20, bold: true, lead: 25, after: 2 });
  d.para('Date: ' + (rec.date || '') + (rec.time ? '    Time: ' + rec.time : '') + '\nLocation: ' + (rec.location || 'Council Chambers'), { size: 10, lead: 14 });
  if (rec.rule) d.para('Vote needed to pass: ' + rec.rule, { size: 10, lead: 14 });
  if (rec.presidedBy) d.para('Presiding: ' + rec.presidedBy + (rec.actingChair ? ' (acting chair)' : ''), { size: 10, lead: 14 });
  if (rec.archivedAt) d.para('Prepared: ' + rec.archivedAt, { size: 9, gray: 0.4 });
  d.rule(0.3, 1);

  // members present
  const council = users.filter(u => ['president', 'secretary', 'member'].includes(u.role));
  if (council.length) {
    d.heading('Members');
    d.table([{ w: 70 }, { w: 200 }, { w: 242 }], [label, 'Name', 'Role'],
      council.sort((a, b) => (a.seat || 999) - (b.seat || 999)).map(u => [u.seat ? String(u.seat) : '-', u.name, roleWord(u.role)]));
  }

  // summary
  const agenda = rec.agenda || [];
  const finalRound = it => {
    if (it.voteResult) return it.voteResult;
    return null;
  };
  const sumRows = agenda.map((it, i) => {
    const vr = finalRound(it), rounds = (it.voteRounds || []).filter(r => r.outcome !== 'cleared');
    let res = '-';
    if (vr) res = (vr.passed ? 'PASSED' : 'FAILED') + '  ' + vr.yes + '-' + vr.no + '-' + vr.abs;
    else if (it.status === 'deferred') res = 'Deferred' + (it.deferredTo ? ' to ' + it.deferredTo : '');
    else if (it.type !== 'action') res = 'n/a';
    return [String(i + 1), it.title || '', statusWord(it.status), res, String(rounds.length || (vr ? 1 : 0))];
  });
  if (sumRows.length) {
    d.heading('Summary of Items');
    d.table([{ w: 26, align: 'c' }, { w: 220 }, { w: 80 }, { w: 130 }, { w: 56, align: 'c' }], ['#', 'Item', 'Status', 'Result (For-Against-Abstain)', 'Votes held'], sumRows);
  }

  d.heading('Agenda Items and Voting Detail', 14);
  d.rule(0.3, 1);

  const votesTable = (list) => {
    d.table([{ w: 50, align: 'c' }, { w: 250 }, { w: 120 }, { w: 92 }], [label, 'Member', 'Role', 'Vote'],
      list.map(v => [v.seat ? String(v.seat) : '-', v.name, roleWord(v.role), voteWord(v.vote)]), { after: 4 });
  };

  agenda.forEach((it, i) => {
    d.band((i + 1) + '.  ' + (it.title || '(untitled)'));
    if (it.presentedBy) d.para('Presented by: ' + it.presentedBy, { size: 10 });
    if (it.desc) d.para(it.desc, { size: 10 });
    if (it.notes) d.para('Staff report / notes: ' + it.notes, { size: 10 });
    d.para('Type: ' + typeWord(it.type) + '     Status: ' + statusWord(it.status) + (it.failReason ? '  (' + it.failReason + ')' : ''), { size: 9, gray: 0.35, after: 3 });

    if (it.type === 'action') {
      let rounds = it.voteRounds || [];
      if (!rounds.length) {   // records archived before round tracking existed
        const mk = (votes, vr, kind) => ({ n: 1, kind, outcome: vr.passed ? 'passed' : 'failed', yes: vr.yes, no: vr.no, abs: vr.abs, passed: vr.passed,
          motionBy: kind === 'deferral' ? it.deferMotionBy : (it.motionBy || (it.motion && it.motion.madeBy && it.motion.madeBy.name)),
          secondBy: kind === 'deferral' ? it.deferSecondBy : (it.secondBy || (it.motion && it.motion.secondBy && it.motion.secondBy.name)),
          voters: voters.map(u => ({ id: u.id, name: u.name, seat: u.district || null, role: u.role, vote: (votes || {})[u.id] || (votes || {})[String(u.id)] || null })) });
        if (it.deferVoteResult) rounds.push(mk(it.deferVotes, it.deferVoteResult, 'deferral'));
        if (it.voteResult) rounds.push(mk(it.votes, it.voteResult, 'motion'));
        rounds.forEach((r, k) => r.n = k + 1);
      }
      const motionName = it.motionBy || (it.motion && it.motion.madeBy && it.motion.madeBy.name);
      if (!rounds.length) {
        if (motionName) d.para('Motion by ' + motionName + '; seconded by ' + ((it.secondBy || (it.motion && it.motion.secondBy && it.motion.secondBy.name)) || 'no second') + '. No vote was recorded.', { size: 10 });
        else d.para('No motion was made.', { size: 10 });
      }
      rounds.forEach(r => {
        d.gap(3);
        const title = (rounds.length > 1 ? 'Vote ' + r.n + ' of ' + rounds.length + ' - ' : 'Vote - ') + (r.kind === 'deferral' ? 'Motion to defer' : 'Motion');
        d.ensure(60);
        d.para(title, { size: 10.5, bold: true, keep: 3 });
        d.para('Motion made by: ' + (r.motionBy || '-') + '      Seconded by: ' + (r.secondBy || '(none)'), { size: 10, keep: 2 });
        if (r.rule && r.outcome !== 'cleared') d.para('Needed to pass: ' + r.rule, { size: 9, gray: 0.35 });
        if (r.presidedBy) d.para('Presiding: ' + r.presidedBy + (r.actingChair ? ' (acting chair)' : ''), { size: 9, gray: 0.35 });
        if (r.kind === 'deferral' && (r.deferredTo || r.deferMemo)) d.para('Deferred to: ' + (r.deferredTo || '-') + (r.deferMemo ? '     Reason: ' + r.deferMemo : ''), { size: 10 });
        if (r.outcome === 'cleared') {
          d.para('RESULT: CLEARED BY SECRETARY BEFORE A FINAL RESULT WAS RECORDED  (' + tally(r) + ' at time of clearing)', { size: 10, bold: true });
        } else {
          d.para('RESULT: ' + (r.passed ? 'PASSED' : 'FAILED') + '  -  ' + tally(r), { size: 10, bold: true, after: 2 });
        }
        if (r.at) d.para('Recorded: ' + r.at, { size: 8.5, gray: 0.4, after: 2 });
        if (r.voters && r.voters.length) votesTable(r.voters);
      });
      if (it.status === 'deferred') {
        d.para('Deferral details', { size: 10.5, bold: true, keep: 3 });
        d.para('Motion to defer by: ' + (it.deferMotionBy || '-') + '     Seconded by: ' + (it.deferSecondBy || '-') + '\nDeferred until: ' + (it.deferredTo || '(date not specified)') + (it.deferMemo ? '\nReason / memo: ' + it.deferMemo : '') + (it.deferredAt ? '\nDeferred at: ' + it.deferredAt : ''), { size: 10, after: 3 });
      }
      if ((it.status === 'failed' || it.failReason) && !rounds.length) d.para('No vote held - item failed for lack of motion or second.', { size: 10 });
    }

    // speakers
    const all = rec.speakers || [];
    const mine = (it.speakers || all.filter(sp => (sp.agendaItems || []).some(a => a === it.id || String(a) === String(it.id))))
      .filter(sp => sp.status === 'done' || sp.timeSpoken > 0);
    const spk = it.type === 'public' && !it.speakers ? all.filter(sp => sp.status === 'done' || sp.timeSpoken > 0) : mine;
    if (spk.length) {
      d.gap(3); d.para('Public comment speakers', { size: 10.5, bold: true, keep: 3 });
      d.table([{ w: 24, align: 'c' }, { w: 130 }, { w: 220 }, { w: 70, align: 'c' }, { w: 68, align: 'c' }], ['#', 'Name', 'Topic / address', 'Allotted', 'Used'],
        spk.map((sp, k) => {
          const allot = (sp.timeLimit || 300) + (sp.donatedTime || 0) + (sp.extendedTime || 0);
          return [String(k + 1), sp.name || '', [sp.topic, sp.address].filter(Boolean).join(' - '), fmtSec(allot), fmtSec(sp.timeSpoken || allot)];
        }), { after: 2 });
    }
    d.gap(4);
  });

  if (!agenda.length) d.para('This meeting has no agenda items.', { size: 10 });
  return d.build();
}

module.exports = { buildMeetingPdf, Doc };
