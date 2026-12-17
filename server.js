// Skyline Smash VR room server.
//
// Players connect over a WebSocket. Text frames are small JSON control
// messages (make a room, join one, who came and went). Binary frames are game
// messages; the server just passes each one on to everyone else in the same
// room, and never reads inside them.
//
// Run: npm install && npm start   (listens on $PORT, default 8080)

const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT = parseInt(process.env.PORT || "8080", 10);
// v0.22.55 (Leo: "more public lobbies ... only 24 people in a lobby, so it
// doesn't lag that much"): up to 24 a room. RANDOM fills the busiest public
// room that still has space, and opens a new public room once they're all full.
const MAX_PLAYERS = 24;
const MAX_ROOMS = 500;
const MAX_FRAME = 256 * 1024;        // biggest single message a player may send
const RATE_BYTES = 400 * 1024;       // per player, per second, before we drop
const PROTOCOL = 1;
const KEEP_EMPTY_MS = 15 * 60 * 1000;  // how long an empty private room keeps its code

const Villain = require("./villain");   // v0.22.33: Be the Villain rounds
const Worthy = require("./worthy");     // v0.22.35: the Owner makes players worthy of the Storm Hammer
const rooms = new Map();             // code -> { code, public, players: Map(id -> ws) }
let nextId = 2;                      // ids start at 2 (1 means "nobody" in the game)

function newCode() {
  for (let tries = 0; tries < 1000; tries++) {
    const code = String(1000 + Math.floor(Math.random() * 9000));
    if (!rooms.has(code)) return code;
  }
  return null;
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function makeRoom(isPublic, mode) {
  if (rooms.size >= MAX_ROOMS) return null;
  const code = newCode();
  if (!code) return null;
  // mode: "free" (the normal game) or "villain" (Be the Villain, v0.22.33)
  const room = { code, public: !!isPublic, players: new Map(), mode: mode === "villain" ? "villain" : "free" };
  rooms.set(code, room);
  return room;
}

// ---------------------------------------------------------------- the Owner
// The server, not the game, decides who the Owner is. A copied Owner APK gets
// no owner powers in rooms: the game only turns them on, and other headsets
// only accept the Owner's PvP hits and gifts, when this server says so.
//
// Now: OWNER_KEY (a Render environment variable). The Owner types the same key
// once on the computer in his apartment (OPTIONS, 5); it's never in any APK.
//
// Later, once the game is on the Meta store: the game sends its Meta user id
// and a user proof (nonce) from the Platform SDK, and this server asks Meta
// whether it's real (needs META_APP_ID, META_APP_SECRET and OWNER_META_ID).
const OWNER_KEY = String(process.env.OWNER_KEY || "").trim();
const META_APP_ID = String(process.env.META_APP_ID || "").trim();
const META_APP_SECRET = String(process.env.META_APP_SECRET || "").trim();
const OWNER_META_ID = String(process.env.OWNER_META_ID || "").trim();
const OWNER_TRIES = 5;   // wrong keys per connection before it stops listening

function sameSecret(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

function ownersIn(room) {
  return [...room.players.values()].filter(w => w.owner).map(w => w.id);
}

function tellOwners(room) {
  if (!room) return;
  const ids = ownersIn(room);
  for (const [, other] of room.players) send(other, { t: "owners", ids });
}

function setOwner(ws, ok, how) {
  // v0.22.38: keyOwner is the real Owner (their key or Meta account); an
  // admin is an Owner too, given by the real Owner (see "admins" below)
  ws.keyOwner = !!ok;
  ws.owner = ws.keyOwner || !!ws.admin;
  if (!ws.owner) send(ws, { t: "owner_no", how });
  else send(ws, { t: "owner_ok", how: ws.keyOwner ? how : "admin" });
  tellOwners(ws.room);
  if (ws.owner) { sendLists(ws); sendPending(ws); sendReports(ws); }
}

// v0.22.38: make a game an admin (on) or not (off) right now, wherever it is
function setAdmin(ws, on) {
  if (!!ws.admin === on) return;
  ws.admin = on;
  ws.owner = !!ws.keyOwner || on;
  send(ws, { t: "admin", on });
  if (on) setOwner(ws, ws.keyOwner, "admin");
  else tellOwners(ws.room);
}

// Meta's own check of a user proof from the Platform SDK.
function metaCheck(userId, nonce, finish) {
  let answered = false;
  const done = (ok) => { if (!answered) { answered = true; finish(ok); } };
  if (!META_APP_ID || !META_APP_SECRET || !OWNER_META_ID) return done(false);
  if (!/^[0-9]{1,24}$/.test(userId) || !/^[A-Za-z0-9_\-]{8,512}$/.test(nonce)) return done(false);
  if (userId !== OWNER_META_ID) return done(false);
  const body = new URLSearchParams({
    access_token: `OC|${META_APP_ID}|${META_APP_SECRET}`, nonce, user_id: userId,
  }).toString();
  const req = https.request({
    host: "graph.oculus.com", path: "/user_nonce_validate", method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body) },
    timeout: 8000,
  }, (res) => {
    let text = "";
    res.on("data", (c) => { if (text.length < 4096) text += c; });
    res.on("end", () => {
      try { done(JSON.parse(text).is_valid === true); } catch { done(false); }
    });
  });
  req.on("error", () => done(false));
  req.on("timeout", () => { req.destroy(); done(false); });
  req.end(body);
}

// ---------------------------------------------------------- bans and mods
// Every game (v0.22.14 and newer) makes a random player id the first time it
// starts and keeps it on the headset. Bans and mods are kept by that id, here
// on the server, so a banned game can't join any room. Only the Owner can make
// or remove mods, accept a ban, or unban. A mod's ban goes to the Owner, who
// accepts it (and picks how long) or cancels it.
//
// v0.22.31: the Owner can make a mod a TRUSTED MOD. A trusted mod's blue Ban
// Hammer bans straight away (for BLUE_BAN_MINS), with no wait for the Owner,
// and the Owner is told who banned whom. Only the Owner can make or remove
// trusted mods; a trusted mod can't ban the Owner or another trusted mod
// (v0.22.32: plain mods, yes).
//
// The lists are saved to DATA_FILE. Render's free plan forgets files when the
// server restarts, so the Owner's game keeps a copy too and puts the lists
// back the next time the Owner is confirmed after a restart.
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "lists.json");
const bans = new Map();      // player id -> { name, until }  (until 0 = forever, else ms)
const mods = new Map();      // player id -> name
const trusted = new Set();   // player ids of trusted mods (always mods too)
// v0.22.38 (Leo: "a give admin thing and remove admin ... it gives everything
// to them ... forever"): an admin is an Owner in every room, kept here for
// good until the real Owner removes it. Only the real Owner can give or
// remove admin; an admin can't ban the Owner or another admin.
const admins = new Map();    // player id -> name
const gifts = new Map();     // v0.22.39: player id -> name, worthy of the Storm Hammer for good
const BLUE_BAN_MINS = 1440;  // a blue Ban Hammer ban lasts a day
const seen = new Map();      // NAME -> player id, the last game seen with that name
const pending = new Map();   // request id -> { from, fromPid, pid, name, at }
let nextReq = 1;
let fresh = true;            // true until the lists were read from disk or put back

function loadLists() {
  try {
    const j = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    for (const b of j.bans || []) if (validPid(b.pid)) bans.set(b.pid, { name: cleanName(b.name), until: Number(b.until) || 0 });
    for (const m of j.mods || []) if (validPid(m.pid)) { mods.set(m.pid, cleanName(m.name)); if (m.trusted === true) trusted.add(m.pid); }
    for (const a of Array.isArray(j.admins) ? j.admins : []) if (validPid(a.pid)) admins.set(a.pid, cleanName(a.name));
    for (const a of Array.isArray(j.worthy) ? j.worthy : []) if (validPid(a.pid)) gifts.set(a.pid, cleanName(a.name));
    for (const [n, pid] of Object.entries(j.seen || {})) if (validPid(pid)) seen.set(cleanName(n), pid);
    for (const r of (Array.isArray(j.reports) ? j.reports : []).slice(-100)) {
      const rid = Number(r.rid);
      if (!(rid > 0)) continue;
      reports.set(rid, { rid, from: cleanName(r.from), fromPid: validPid(r.fromPid) ? r.fromPid : "", pid: validPid(r.pid) ? r.pid : "",
        name: cleanName(r.name), why: REPORT_WHY.includes(r.why) ? r.why : "SOMETHING ELSE", room: String(r.room || "").slice(0, 6), at: Number(r.at) || 0 });
      nextReport = Math.max(nextReport, rid + 1);
    }
    fresh = false;
  } catch { /* first start, or the file is gone */ }
}

function saveLists() {
  fresh = false;   // the lists here are the ones that count now
  const j = {
    bans: [...bans].map(([pid, b]) => ({ pid, name: b.name, until: b.until })),
    mods: modList(),
    admins: adminList(),
    worthy: worthyList(),
    seen: Object.fromEntries([...seen].slice(-2000)),
    reports: [...reports.values()].slice(-100),
  };
  try {
    fs.writeFileSync(DATA_FILE + ".tmp", JSON.stringify(j));
    fs.renameSync(DATA_FILE + ".tmp", DATA_FILE);
  } catch (e) { console.log("couldn't save the lists:", e.message); }
}

function worthyList() { return [...gifts].map(([pid, name]) => ({ pid, name })); }
function adminList() { return [...admins].map(([pid, name]) => ({ pid, name })); }
function modList() { return [...mods].map(([pid, name]) => (trusted.has(pid) ? { pid, name, trusted: true } : { pid, name })); }

function validPid(pid) { return typeof pid === "string" && /^[a-f0-9]{16,64}$/.test(pid); }
// Names: capitals, numbers, spaces and . _ - (Meta names like SPIDER8413.2022), at most 20.
const NAME_MAX = 20;
function cleanName(n) { return String(n || "").toUpperCase().replace(/[^A-Z0-9 ._-]/g, "").trim().slice(0, NAME_MAX).trim(); }

// ms of ban left: 0 = not banned, -1 = forever
function banLeft(pid) {
  const b = pid && bans.get(pid);
  if (!b) return 0;
  if (!b.until) return -1;
  const left = b.until - Date.now();
  if (left > 0) return left;
  bans.delete(pid);
  saveLists();
  return 0;
}

function allSockets() { return [...wss.clients]; }
function socketsOf(pid) { return allSockets().filter(w => w.pid === pid); }
function owners() { return allSockets().filter(w => w.owner); }

function findTarget(ws, m) {
  // a player in your room (by their room id), or anyone by the name they play as
  if (m.id !== undefined && ws.room) {
    const t = ws.room.players.get(Number(m.id));
    if (t) return { pid: t.pid, name: t.name || "", ws: t };
  }
  const name = cleanName(m.name);
  if (name) {
    const live = allSockets().find(w => w.name === name && w.pid);
    if (live) return { pid: live.pid, name, ws: live };
    if (seen.has(name)) return { pid: seen.get(name), name };
    for (const [pid, b] of bans) if (b.name === name) return { pid, name };
    for (const [pid, n] of mods) if (n === name) return { pid, name };
    for (const [pid, n] of admins) if (n === name) return { pid, name };
  }
  return null;
}

// Players whose game is too old to have a player id can't be banned for good.
// The Owner's ban kicks them out of the room instead, and keeps that
// connection's address out of that room for a while.
const KICK_MINS = 10;
const kicks = new Map();   // "room code|address" -> until (ms)
function kickedFrom(code, ip) {
  const k = `${code}|${ip}`;
  const until = kicks.get(k);
  if (!until) return false;
  if (until > Date.now()) return true;
  kicks.delete(k);
  return false;
}
function kick(t) {
  const room = t.room;
  if (room && t.ip) {
    kicks.set(`${room.code}|${t.ip}`, Date.now() + KICK_MINS * 60000);
    while (kicks.size > 5000) kicks.delete(kicks.keys().next().value);
  }
  send(t, { t: "error", why: "kicked" });
  leave(t);
  try { t.close(); } catch {}
}

function applyBan(pid, name, mins) {
  const until = mins > 0 ? Date.now() + Math.min(mins, 525600) * 60000 : 0;
  bans.set(pid, { name, until });
  saveLists();
  const left = banLeft(pid);
  for (const w of socketsOf(pid)) {
    if (w.owner) continue;
    send(w, { t: "banned", left });
    leave(w);
  }
}

function sendLists(ws) {
  const now = Date.now();
  send(ws, {
    t: "lists", fresh,
    bans: [...bans].filter(([pid]) => banLeft(pid) !== 0).map(([pid, b]) => ({ pid, name: b.name, until: b.until, left: b.until ? b.until - now : -1 })),
    mods: modList(),
    admins: adminList(),
    worthy: worthyList(),
  });
}

// ---------------------------------------------------------------- reports
// Any player can report another player in their room (v0.22.24). The report
// goes to the Owner straight away if they're on, or when they're next
// confirmed, and is written to the server's log. The Owner can ban from it
// or dismiss it. The newest 100 are kept with the lists.
const REPORT_WHY = ["MEAN OR RUDE", "CHEATING", "BAD NAME", "ANNOYING ME", "SOMETHING ELSE"];
const reports = new Map();   // report id -> { rid, from, fromPid, pid, name, why, room, at }
let nextReport = 1;

function reportOut(r) {
  return { rid: r.rid, from: r.from, name: r.name, why: r.why, room: r.room, at: r.at };
}

function sendReports(ws) {
  send(ws, { t: "reports", list: [...reports.values()].map(reportOut) });
}

function onReport(ws, m) {
  if (m.t === "report_done") {
    if (!ws.owner) return;
    const rid = Number(m.rid);
    if (!reports.delete(rid)) return;
    saveLists();
    for (const o of owners()) send(o, { t: "report_gone", rid });
    return;
  }
  // "report"
  const t = ws.room && ws.room.players.get(Number(m.id));
  if (!t || t === ws) return send(ws, { t: "report_no", why: "not_found" });
  const name = t.name || "A PLAYER";
  const now = Date.now();
  if (now - (ws.lastReport || 0) < 5000) return send(ws, { t: "report_no", why: "wait", name });
  ws.lastReport = now;
  if (!ws.reported) ws.reported = new Map();
  if (now - (ws.reported.get(t.id) || 0) < 10 * 60000) return send(ws, { t: "report_ok", name, again: true, owner_on: owners().length > 0 });
  ws.reported.set(t.id, now);
  const why = REPORT_WHY.includes(String(m.why)) ? String(m.why) : "SOMETHING ELSE";
  const r = { rid: nextReport++, from: ws.name || "A PLAYER", fromPid: ws.pid || "", pid: t.pid || "", name, why, room: ws.room.code, at: now };
  reports.set(r.rid, r);
  while (reports.size > 100) reports.delete(reports.keys().next().value);
  saveLists();
  console.log(`report ${r.rid}: ${r.from} reported ${r.name} (${r.pid || "old game"}) in room ${r.room}: ${r.why}`);
  for (const o of owners()) send(o, { t: "report_in", ...reportOut(r) });
  send(ws, { t: "report_ok", name, owner_on: owners().length > 0 });
}

function sendPending(ws) {
  for (const [rid, r] of pending) send(ws, { t: "ban_req", rid, from: r.from, name: r.name });
}

function onTools(ws, m) {
  const isMod = ws.pid && mods.has(ws.pid);
  const isTrusted = isMod && trusted.has(ws.pid);
  switch (m.t) {
    case "ban": {
      if (!ws.owner && !isMod) return send(ws, { t: "tool_no", why: "not_allowed", name: cleanName(m.name) });
      const blue = m.blue === true;
      if (blue && !ws.owner && !isTrusted) return send(ws, { t: "tool_no", why: "not_trusted", name: cleanName(m.name) });
      const t = findTarget(ws, m);
      if (t && !t.pid && t.ws && !t.ws.owner) {
        // an old version of the game: the Owner can still kick them out
        if (!ws.owner) return send(ws, { t: "tool_no", why: "old_game", name: t.name });
        kick(t.ws);
        return send(ws, { t: "kick_ok", name: t.name, mins: KICK_MINS });
      }
      if (!t || !t.pid) return send(ws, { t: "tool_no", why: "not_found", name: cleanName(m.name) });
      if (t.ws && t.ws.owner) return send(ws, { t: "tool_no", why: "owner", name: t.name });
      if (admins.has(t.pid)) return send(ws, { t: "tool_no", why: "owner", name: t.name });
      if (ws.owner) {
        const mins = blue ? BLUE_BAN_MINS : (Number(m.mins) || 0);
        applyBan(t.pid, t.name, mins);
        return send(ws, { t: "ban_ok", name: t.name, mins, blue });
      }
      if (blue) {
        // a trusted mod's blue hammer: banned straight away. v0.22.32 (Leo:
        // "make it so that blue hammers can ban mods"): plain mods too, but
        // not another trusted mod (only the Owner can ban those)
        if (trusted.has(t.pid)) return send(ws, { t: "tool_no", why: "trusted", name: t.name });
        const now = Date.now();
        if (now - (ws.lastReq || 0) < 3000) return send(ws, { t: "tool_no", why: "wait", name: t.name });
        ws.lastReq = now;
        applyBan(t.pid, t.name, BLUE_BAN_MINS);
        console.log(`blue ban: trusted mod ${ws.name} (${ws.pid}) banned ${t.name} (${t.pid}) for ${BLUE_BAN_MINS} min`);
        for (const o of owners()) send(o, { t: "ban_note", from: ws.name || "A TRUSTED MOD", name: t.name, mins: BLUE_BAN_MINS });
        return send(ws, { t: "ban_ok", name: t.name, mins: BLUE_BAN_MINS, blue: true });
      }
      // a mod: ask the Owner
      const now = Date.now();
      if (now - (ws.lastReq || 0) < 5000) return send(ws, { t: "tool_no", why: "wait", name: t.name });
      ws.lastReq = now;
      for (const [rid, r] of pending) if (r.pid === t.pid) pending.delete(rid);
      const rid = nextReq++;
      pending.set(rid, { from: ws.name || "A MOD", fromPid: ws.pid, pid: t.pid, name: t.name, at: now });
      while (pending.size > 50) pending.delete(pending.keys().next().value);
      for (const o of owners()) send(o, { t: "ban_req", rid, from: ws.name || "A MOD", name: t.name });
      return send(ws, { t: "ban_sent", name: t.name, owner_on: owners().length > 0 });
    }
    case "ban_answer": {
      if (!ws.owner) return send(ws, { t: "tool_no", why: "not_allowed", name: cleanName(m.name) });
      const r = pending.get(Number(m.rid));
      if (!r) return;
      pending.delete(Number(m.rid));
      const ok = m.ok === true;
      if (ok) applyBan(r.pid, r.name, Number(m.mins) || 0);
      for (const w of socketsOf(r.fromPid)) send(w, { t: ok ? "ban_accepted" : "ban_cancelled", name: r.name });
      for (const o of owners()) send(o, { t: "ban_req_done", rid: Number(m.rid) });
      return send(ws, ok ? { t: "ban_ok", name: r.name, mins: Number(m.mins) || 0 } : { t: "ban_dropped", name: r.name });
    }
    case "mod":
    case "unmod": {
      if (!ws.owner) return send(ws, { t: "tool_no", why: "not_allowed", name: cleanName(m.name) });
      const t = findTarget(ws, m);
      if (!t || !t.pid) return send(ws, { t: "tool_no", why: "not_found", name: cleanName(m.name) });
      const on = m.t === "mod";
      if (on) mods.set(t.pid, t.name); else { mods.delete(t.pid); trusted.delete(t.pid); }
      saveLists();
      for (const w of socketsOf(t.pid)) send(w, { t: "mod", on, trusted: on && trusted.has(t.pid) });
      return send(ws, { t: "mod_ok", name: t.name, on });
    }
    case "trust":
    case "untrust": {
      // v0.22.31: trusted mods (a mod whose blue Ban Hammer bans straight away)
      if (!ws.owner) return send(ws, { t: "tool_no", why: "not_allowed", name: cleanName(m.name) });
      const t = findTarget(ws, m);
      if (!t || !t.pid) return send(ws, { t: "tool_no", why: "not_found", name: cleanName(m.name) });
      const on = m.t === "trust";
      if (on) { mods.set(t.pid, t.name); trusted.add(t.pid); } else trusted.delete(t.pid);
      saveLists();
      for (const w of socketsOf(t.pid)) send(w, { t: "mod", on: mods.has(t.pid), trusted: on });
      return send(ws, { t: "trust_ok", name: t.name, on });
    }
    case "admin":
    case "unadmin": {
      // v0.22.38: only the real Owner (not an admin) gives or removes admin
      if (!ws.keyOwner) return send(ws, { t: "tool_no", why: "not_allowed", name: cleanName(m.name) });
      const t = findTarget(ws, m);
      if (!t || !t.pid) return send(ws, { t: "tool_no", why: "not_found", name: cleanName(m.name) });
      if (t.pid === ws.pid) return send(ws, { t: "tool_no", why: "owner", name: t.name });
      const on = m.t === "admin";
      if (on) { admins.set(t.pid, t.name); bans.delete(t.pid); } else admins.delete(t.pid);
      saveLists();
      for (const w of socketsOf(t.pid)) setAdmin(w, on);
      for (const o of owners()) sendLists(o);
      return send(ws, { t: "admin_ok", name: t.name, on });
    }
    case "unban": {
      if (!ws.owner) return send(ws, { t: "tool_no", why: "not_allowed", name: cleanName(m.name) });
      // Every ban that matches: the player id the Owner's list gave, every
      // ban kept under that name (someone else may play under the name now,
      // or the banned game was put on again), and the player aimed at.
      const name = cleanName(m.name);
      const hit = new Set();
      if (validPid(m.pid) && bans.has(m.pid)) hit.add(m.pid);
      if (name) for (const [pid, b] of bans) if (b.name === name) hit.add(pid);
      const t = findTarget(ws, m);
      if (t && t.pid && bans.has(t.pid)) hit.add(t.pid);
      const shown = name || (t ? t.name : "") || (hit.size ? bans.get([...hit][0]).name : "");
      if (!hit.size) return send(ws, { t: "tool_no", why: "not_banned", name: shown });
      for (const pid of hit) {
        bans.delete(pid);
        for (const w of socketsOf(pid)) send(w, { t: "unbanned" });
      }
      saveLists();
      return send(ws, { t: "unban_ok", name: shown, n: hit.size });
    }
    case "lists":
      if (ws.owner) sendLists(ws);
      return;
    case "restore": {
      // after a restart, the Owner's game puts its copy of the lists back
      if (!ws.keyOwner || !fresh) return;
      for (const b of (Array.isArray(m.bans) ? m.bans : []).slice(0, 2000)) {
        if (validPid(b.pid) && (!b.until || Number(b.until) > Date.now())) bans.set(b.pid, { name: cleanName(b.name), until: Number(b.until) || 0 });
      }
      for (const x of (Array.isArray(m.mods) ? m.mods : []).slice(0, 500)) if (validPid(x.pid)) { mods.set(x.pid, cleanName(x.name)); if (x.trusted === true) trusted.add(x.pid); }
      for (const x of (Array.isArray(m.admins) ? m.admins : []).slice(0, 100)) if (validPid(x.pid)) admins.set(x.pid, cleanName(x.name));
      for (const x of (Array.isArray(m.worthy) ? m.worthy : []).slice(0, 500)) if (validPid(x.pid)) gifts.set(x.pid, cleanName(x.name));
      fresh = false;
      saveLists();
      for (const [pid] of bans) for (const w of socketsOf(pid)) if (!w.owner) { send(w, { t: "banned", left: banLeft(pid) }); leave(w); }
      for (const [pid] of mods) for (const w of socketsOf(pid)) send(w, { t: "mod", on: true, trusted: trusted.has(pid) });
      for (const [pid] of admins) for (const w of socketsOf(pid)) setAdmin(w, true);
      for (const [pid] of gifts) for (const w of socketsOf(pid)) send(w, { t: "worthy_me", on: true, quiet: true });
      return sendLists(ws);
    }
  }
}

function enter(ws, room) {
  leave(ws);
  const others = [...room.players.keys()];
  room.players.set(ws.id, ws);
  room.emptySince = 0;
  ws.room = room;
  send(ws, { t: "joined", id: ws.id, code: room.code, public: room.public, peers: others, max: MAX_PLAYERS, owners: ownersIn(room), mode: room.mode });
  for (const [, other] of room.players) {
    if (other !== ws) send(other, { t: "peer_join", id: ws.id });
  }
  if (ws.owner) tellOwners(room);
  Villain.onEnter(room, ws, send);
  Worthy.onEnter(room, ws, send);
}

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  room.players.delete(ws.id);
  ws.room = null;
  for (const [, other] of room.players) send(other, { t: "peer_left", id: ws.id });
  Villain.onLeave(room, ws, send);
  Worthy.onLeave(room, ws, send);
  if (room.players.size === 0) {
    // A private room stays open a while after everyone has gone, so its code
    // still works when a headset went to sleep (taken off to tell a friend the
    // code) or lost its Wi-Fi for a moment. Public rooms close at once.
    if (room.public) rooms.delete(room.code);
    else room.emptySince = Date.now();
  }
}

function onControl(ws, text) {
  let m;
  try { m = JSON.parse(text); } catch { return; }
  if (!m || typeof m.t !== "string") return;
  if (["create", "random", "join"].includes(m.t) && !ws.owner) {
    const left = banLeft(ws.pid);
    if (left !== 0) return send(ws, { t: "error", why: "banned", left });
  }
  switch (m.t) {
    case "me": {
      // who this game is: its own player id and the name it plays as
      if (validPid(m.pid) && !ws.pid) ws.pid = m.pid;
      ws.name = cleanName(m.name);
      if (ws.pid && ws.name) {
        seen.delete(ws.name);
        seen.set(ws.name, ws.pid);
        while (seen.size > 5000) seen.delete(seen.keys().next().value);
        if (mods.has(ws.pid) && mods.get(ws.pid) !== ws.name) { mods.set(ws.pid, ws.name); saveLists(); }
        if (admins.has(ws.pid) && admins.get(ws.pid) !== ws.name) { admins.set(ws.pid, ws.name); saveLists(); }
        if (gifts.has(ws.pid) && gifts.get(ws.pid) !== ws.name) { gifts.set(ws.pid, ws.name); saveLists(); }
        const b = bans.get(ws.pid);
        if (b && b.name !== ws.name) b.name = ws.name;
      }
      const isAdmin = !!(ws.pid && admins.has(ws.pid));
      send(ws, { t: "you", mod: !!(ws.pid && mods.has(ws.pid)), trusted: !!(ws.pid && trusted.has(ws.pid)), admin: isAdmin, banned: banLeft(ws.pid), worthy: !!(ws.pid && gifts.has(ws.pid)) });
      if (isAdmin) setAdmin(ws, true);
      if (!ws.owner && banLeft(ws.pid) !== 0 && ws.room) leave(ws);
      break;
    }
    case "ban": case "ban_answer": case "mod": case "unmod": case "trust": case "untrust": case "unban": case "lists": case "restore": case "admin": case "unadmin":
      onTools(ws, m);
      break;
    case "report": case "report_done":
      onReport(ws, m);
      break;
    case "create": {
      const room = makeRoom(m.public === true, m.mode);
      if (!room) return send(ws, { t: "error", why: "full" });
      enter(ws, room);
      break;
    }
    case "random": {
      // v0.22.33: a Be the Villain player only goes to villain rooms, and
      // everyone else only to normal ones
      const want = m.mode === "villain" ? "villain" : "free";
      const open = [...rooms.values()].filter(r => r.public && (r.mode || "free") === want && r.players.size < MAX_PLAYERS && r !== ws.room && (ws.owner || !kickedFrom(r.code, ws.ip)));
      // the busiest one with space first (players meet each other), a new one when all are full
      let room = null;
      for (const r of open) if (!room || r.players.size > room.players.size) room = r;
      if (!room) room = makeRoom(true, want);
      if (!room) return send(ws, { t: "error", why: "full" });
      enter(ws, room);
      break;
    }
    case "join": {
      const code = String(m.code || "").replace(/[^0-9]/g, "").slice(0, 6);
      const room = rooms.get(code);
      if (!room) return send(ws, { t: "error", why: "no_room", code });
      if (room.players.size >= MAX_PLAYERS) return send(ws, { t: "error", why: "room_full", code });
      if (!ws.owner && kickedFrom(room.code, ws.ip)) return send(ws, { t: "error", why: "kicked", code });
      enter(ws, room);
      break;
    }
    case "leave":
      leave(ws);
      break;
    case "vvote": case "vhit": case "vrip":
      Villain.onMessage(ws, m, send);
      break;
    case "worthy": case "worthy_name": case "hlift": case "hdrop": case "hback":
      Worthy.onMessage(ws, m, send);
      break;
    case "owner": {
      ws.ownerTries = (ws.ownerTries || 0) + 1;
      if (ws.ownerTries > OWNER_TRIES) return send(ws, { t: "owner_no", how: "key", why: "tries" });
      const key = String(m.key || "").slice(0, 64);
      setOwner(ws, OWNER_KEY.length >= 8 && key.length > 0 && sameSecret(key, OWNER_KEY), "key");
      break;
    }
    case "meta_owner": {
      ws.ownerTries = (ws.ownerTries || 0) + 1;
      if (ws.ownerTries > OWNER_TRIES) return send(ws, { t: "owner_no", how: "meta", why: "tries" });
      metaCheck(String(m.user_id || ""), String(m.nonce || ""), (ok) => setOwner(ws, ok, "meta"));
      break;
    }
  }
}

// Early Access: while this is on, anyone whose game asks the server gets the
// Early Access badge (kept forever). To end early access, set the environment
// variable EARLY_ACCESS to off on Render (Environment tab) and save.
const EARLY = !/^(off|false|0|no)$/i.test(String(process.env.EARLY_ACCESS || "on").trim());

// The privacy policy for the Meta store listing: <server address>/privacy.
// Put the contact email in the PRIVACY_EMAIL environment variable on Render.
const PRIVACY_EMAIL = String(process.env.PRIVACY_EMAIL || "").trim();
// The policy is never published without a real contact email (Meta's Data Use
// Checkup needs one in it for deletion requests): with PRIVACY_EMAIL missing
// or not an email address, /privacy shows a "not set up" error page instead,
// and the server says so loudly in its log.
const PRIVACY_OK = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(PRIVACY_EMAIL);
function privacyPage() {
  let page;
  try { page = fs.readFileSync(path.join(__dirname, "privacy.html"), "utf8"); } catch { return null; }
  if (!PRIVACY_OK) return null;
  return page.split("{{CONTACT}}").join(contactHtml());
}
function contactHtml() {
  const esc = (t) => t.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  return PRIVACY_OK
    ? `<a href="mailto:${esc(PRIVACY_EMAIL)}">${esc(PRIVACY_EMAIL)}</a>`
    : `the address on our <a href="/privacy">privacy page</a>`;
}
const PRIVACY = privacyPage();
const PRIVACY_MISSING_PAGE = `<!doctype html><meta charset="utf-8"><title>Privacy policy not set up</title>
<body style="font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px">
<h1 style="color:#b00020">Privacy policy not set up yet</h1>
<p>This server has no contact email for privacy and data deletion requests, so the policy is not shown.</p>
<p>Server owner: on Render, open this service, go to <b>Environment</b>, add <b>PRIVACY_EMAIL</b> with your contact email, and save.</p></body>`;
if (!PRIVACY_OK) {
  console.error("!!! PRIVACY_EMAIL is not set (or not an email address): /privacy shows an error page until you set it on Render (Environment tab).");
}

// The game's homepage (the Website field of the Meta store listing): the
// server's own address, e.g. https://skyline-smash-room.onrender.com/
// Its pictures are in site/, and only the files listed here are served.
const SITE_DIR = path.join(__dirname, "site");
const SITE_FILES = { "icon.png": "image/png", "shot1.jpg": "image/jpeg", "shot2.jpg": "image/jpeg", "shot3.jpg": "image/jpeg", "shot4.jpg": "image/jpeg" };
function homePage() {
  let page;
  try { page = fs.readFileSync(path.join(SITE_DIR, "index.html"), "utf8"); } catch { return null; }
  return page.split("{{CONTACT}}").join(contactHtml());
}
const HOME = homePage();

const server = http.createServer((req, res) => {
  if (req.url && /^\/privacy(\.html)?\/?(\?.*)?$/.test(req.url)) {
    if (!PRIVACY) {
      res.writeHead(503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(PRIVACY_MISSING_PAGE);
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "max-age=300" });
    return res.end(PRIVACY);
  }
  const url = String(req.url || "/").split("?")[0];
  if (url.startsWith("/site/")) {
    const name = url.slice(6);
    const type = Object.prototype.hasOwnProperty.call(SITE_FILES, name) ? SITE_FILES[name] : null;
    let data = null;
    if (type) { try { data = fs.readFileSync(path.join(SITE_DIR, name)); } catch {} }
    if (!data) { res.writeHead(404, { "content-type": "text/plain" }); return res.end("Not found\n"); }
    res.writeHead(200, { "content-type": type, "cache-control": "max-age=3600" });
    return res.end(data);
  }
  if ((url === "/" || url === "/index.html") && HOME && /text\/html/.test(String(req.headers.accept || ""))) {
    // a web browser gets the homepage; anything else gets the plain line below
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "max-age=300" });
    return res.end(HOME);
  }
  // Render (and people) can open the address in a browser to check it's up.
  let players = 0;
  for (const r of rooms.values()) players += r.players.size;
  const live = [...rooms.values()].filter(r => r.players.size > 0).length;
  if (req.url && req.url.startsWith("/rooms")) {
    // the open public rooms, for the game's room page (newest game versions)
    const open = [...rooms.values()]
      .filter(r => r.public && r.players.size > 0 && r.players.size < MAX_PLAYERS)
      .map(r => ({ code: r.code, n: r.players.size, mode: r.mode || "free" }))
      .slice(0, 20);
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    // a game that was banned asks with its player id whether it still is
    let ban;
    const q = req.url.indexOf("?pid=");
    if (q >= 0) {
      const pid = req.url.slice(q + 5).split("&")[0];
      if (validPid(pid)) ban = banLeft(pid);
    }
    res.end(JSON.stringify({ v: PROTOCOL, max: MAX_PLAYERS, bans: true, reports: true, trusted: true, admins: true, villain: true, worthy: true, worthy2: true, ban, rooms: live, players, public: open, early: EARLY, owner_check: OWNER_KEY.length >= 8 || !!(META_APP_ID && META_APP_SECRET && OWNER_META_ID) }));
    return;
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end(`Skyline Smash room server is running. Rooms: ${live}, players: ${players}\n`);
});

const wss = new WebSocketServer({ server, maxPayload: MAX_FRAME });

wss.on("connection", (ws, req) => {
  ws.id = nextId++;
  // the player's address (Render passes it on in x-forwarded-for); only used
  // to keep a kicked old game out of a room for a few minutes
  ws.ip = String((req && req.headers["x-forwarded-for"]) || (req && req.socket && req.socket.remoteAddress) || "").split(",")[0].trim();
  if (nextId > 2000000000) nextId = 2;
  ws.room = null;
  ws.owner = false;
  ws.alive = true;
  ws.bytes = 0;
  ws.on("pong", () => { ws.alive = true; });
  send(ws, { t: "hello", id: ws.id, v: PROTOCOL });
  ws.on("message", (data, isBinary) => {
    if (!isBinary) return onControl(ws, data.toString());
    ws.bytes += data.length;
    if (ws.bytes > RATE_BYTES || !ws.room) return;
    for (const [, other] of ws.room.players) {
      if (other !== ws && other.readyState === 1) other.send(data, { binary: true });
    }
  });
  ws.on("close", () => leave(ws));
  ws.on("error", () => leave(ws));
});

// Close private rooms that have been empty for a while.
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.players.size === 0 && room.emptySince && now - room.emptySince > KEEP_EMPTY_MS) rooms.delete(code);
  }
}, 30000);

// Byte budget refill, and drop players whose headset went away without saying.
setInterval(() => { for (const ws of wss.clients) ws.bytes = 0; }, 1000);
setInterval(() => Villain.tick(rooms, send), 500);
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 20000);

loadLists();
Worthy.init({ gifts, save: saveLists, socketsOf, findTarget, cleanName, listsToOwners: () => { for (const o of owners()) sendLists(o); } });
server.listen(PORT, () => console.log(`Skyline Smash room server on port ${PORT}`));
