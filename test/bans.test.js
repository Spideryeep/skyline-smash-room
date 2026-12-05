// Tests for the room server's bans and mods. Run with:  npm test
// It starts its own copy of the server on a spare port with a made-up test key
// and a throwaway lists file, so it never touches the real server on Render.
"use strict";
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const WebSocket = require("ws");

const PORT = 18000 + Math.floor(Math.random() * 1000);
const KEY = "TESTKEY12345";
const DATA = path.join(os.tmpdir(), `sf-lists-${process.pid}.json`);
const URL = `ws://127.0.0.1:${PORT}`;
const PIDS = { owner: "a".repeat(32), mod: "b".repeat(32), bad: "c".repeat(32) };

let failed = 0;
function check(ok, what) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failed++;
}

function startServer() {
  const srv = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(PORT), OWNER_KEY: KEY, DATA_FILE: DATA },
    stdio: "ignore",
  });
  return new Promise((res) => setTimeout(() => res(srv), 600));
}

function client(name, pid) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(URL);
    ws.inbox = [];
    ws.waiters = [];
    ws.on("message", (d, bin) => {
      if (bin) return;
      const m = JSON.parse(d.toString());
      ws.inbox.push(m);
      for (const w of ws.waiters.slice()) if (w.test(m)) { ws.waiters.splice(ws.waiters.indexOf(w), 1); w.res(m); }
    });
    ws.on("error", rej);
    ws.on("open", () => {
      ws.say = (m) => ws.send(JSON.stringify(m));
      ws.wait = (t, ms = 2000) => {
        const hit = ws.inbox.find((m) => m.t === t);
        if (hit) { ws.inbox.splice(ws.inbox.indexOf(hit), 1); return Promise.resolve(hit); }
        return new Promise((r2) => {
          const w = { test: (m) => m.t === t, res: (m) => { ws.inbox.splice(ws.inbox.indexOf(m), 1); r2(m); } };
          ws.waiters.push(w);
          setTimeout(() => { const i = ws.waiters.indexOf(w); if (i >= 0) { ws.waiters.splice(i, 1); r2(null); } }, ms);
        });
      };
      if (pid) ws.say({ t: "me", pid, name });   // an old game (no pid) never says who it is
      res(ws);
    });
  });
}

function status(pid) {
  return new Promise((res) => {
    http.get(`http://127.0.0.1:${PORT}/rooms?pid=${pid}`, (r) => {
      let s = "";
      r.on("data", (c) => (s += c));
      r.on("end", () => res(JSON.parse(s)));
    });
  });
}

async function main() {
  try { fs.unlinkSync(DATA); } catch {}
  let srv = await startServer();
  try {
    const owner = await client("LEO", PIDS.owner);
    owner.say({ t: "owner", key: KEY });
    check(!!(await owner.wait("owner_ok")), "the right key makes you the Owner");

    const wrong = await client("FAKE", "d".repeat(32));
    wrong.say({ t: "owner", key: "WRONGKEY999" });
    check(!!(await wrong.wait("owner_no")), "a wrong key does not");
    wrong.close();

    owner.say({ t: "create", public: false });
    const joined = await owner.wait("joined");
    const code = joined && joined.code;
    check(!!code, "the Owner makes a room");

    const mod = await client("MODB", PIDS.mod);
    const bad = await client("BADC", PIDS.bad);
    mod.say({ t: "join", code });
    bad.say({ t: "join", code });
    check(!!(await mod.wait("joined")) && !!(await bad.wait("joined")), "two players join the room");

    mod.say({ t: "ban", name: "BADC", mins: 0 });
    check(!(await bad.wait("banned", 500)), "a player who is not a mod can't ban");

    owner.say({ t: "mod", name: "MODB" });
    const m1 = await mod.wait("mod");
    check(m1 && m1.on === true, "the Owner makes MODB a mod");

    mod.say({ t: "mod", name: "BADC" });
    check(!(await bad.wait("mod", 500)), "a mod can't make other mods");

    mod.say({ t: "ban", name: "BADC", mins: 0 });
    check(!!(await mod.wait("ban_sent")), "a mod's ban goes to the Owner as a request");
    const req = await owner.wait("ban_req");
    check(req && req.name === "BADC", "the Owner sees the request");
    check(!(await bad.wait("banned", 300)), "nobody is banned before the Owner says yes");

    owner.say({ t: "ban_answer", rid: req.rid, ok: true, mins: 60 });
    const b = await bad.wait("banned");
    check(b && b.left > 0, "after the Owner says yes, BADC is banned for an hour");
    check(!!(await mod.wait("ban_accepted")), "the mod hears it was accepted");

    bad.say({ t: "join", code });
    const e = await bad.wait("error");
    check(e && e.why === "banned", "a banned player can't join a room");
    check((await status(PIDS.bad)).ban > 0, "the status page says BADC is banned");

    owner.say({ t: "ban", name: "LEO", mins: 0 });
    check(!(await owner.wait("banned", 400)), "the Owner can't be banned");

    // a player with an old version of the game (no player id)
    const old = await client("", null);
    old.say({ t: "join", code });
    const oj = await old.wait("joined");
    check(!!oj, "a player with an old game joins");
    mod.inbox = mod.inbox.filter((x) => x.t !== "tool_no");   // the "no" when it tried to make a mod
    mod.say({ t: "ban", id: oj.id, mins: 0 });
    const on = await mod.wait("tool_no");
    check(on && on.why === "old_game", "a mod is told that player has an old game");
    owner.say({ t: "ban", id: oj.id, mins: 0 });
    check(!!(await owner.wait("kick_ok")), "the Owner's ban kicks the old game out");
    const ke = await old.wait("error");
    check(ke && ke.why === "kicked", "the old game is told it was kicked");
    const old2 = await client("", null);
    old2.say({ t: "join", code });
    const ke2 = await old2.wait("error");
    check(ke2 && ke2.why === "kicked", "it can't come straight back to that room");
    old2.close();

    // reports: a player reports another player in their room; the Owner gets it
    const ra = await client("ALICE", "e".repeat(32));
    await ra.wait("you");
    const rb = await client("BOB", "f".repeat(32));
    await rb.wait("you");
    ra.say({ t: "report", id: 5, why: "CHEATING" });
    const out = await ra.wait("report_no");
    check(!!out && out.why === "not_found", "you can't report anyone while you're not in a room");
    ra.say({ t: "create", public: false });
    const ja = await ra.wait("joined");
    rb.say({ t: "join", code: ja.code });
    const jb = await rb.wait("joined");
    ra.say({ t: "report", id: ja.id, why: "CHEATING" });
    const self = await ra.wait("report_no");
    check(!!self && self.why === "not_found", "you can't report yourself");
    await new Promise((r) => setTimeout(r, 5100));
    ra.say({ t: "report", id: jb.id, why: "CHEATING" });
    const rok = await ra.wait("report_ok");
    check(!!rok && rok.name === "BOB" && rok.owner_on === true, "a player reports another player in their room");
    const rin = await owner.wait("report_in");
    check(!!rin && rin.name === "BOB" && rin.from === "ALICE" && rin.why === "CHEATING" && rin.room === ja.code, "the Owner gets the report straight away");
    const sneaky = await rb.wait("report_in", 300);
    check(!sneaky, "the reported player doesn't see the report");
    ra.say({ t: "report", id: jb.id, why: "BAD NAME" });
    const fast = await ra.wait("report_no");
    check(!!fast && fast.why === "wait", "reports a few seconds apart are refused");
    rb.say({ t: "report", id: ja.id, why: "<script>" });
    await rb.wait("report_ok");
    const odd = await owner.wait("report_in");
    check(!!odd && odd.why === "SOMETHING ELSE", "a made-up reason is kept as SOMETHING ELSE");
    owner.say({ t: "report_done", rid: odd.rid });
    const gone = await owner.wait("report_gone");
    check(!!gone && gone.rid === odd.rid, "the Owner dismisses a report");
    rb.say({ t: "report_done", rid: rin.rid });
    const notGone = await owner.wait("report_gone", 400);
    check(!notGone, "only the Owner can dismiss a report");
    ra.close();
    rb.close();

    // the lists survive a server restart (on Render, until the free plan wipes the disk)
    for (const c of [owner, mod, bad]) c.close();
    srv.kill();
    await new Promise((r) => setTimeout(r, 300));
    srv = await startServer();
    check((await status(PIDS.bad)).ban > 0, "the ban is still there after a restart");
    const mod2 = await client("MODB", PIDS.mod);
    const you = await mod2.wait("you");
    check(you && you.mod === true, "MODB is still a mod after a restart");

    const owner2 = await client("LEO", PIDS.owner);
    owner2.say({ t: "owner", key: KEY });
    await owner2.wait("owner_ok");
    const kept = await owner2.wait("reports");
    check(!!kept && kept.list.length === 1 && kept.list[0].name === "BOB" && kept.list[0].why === "CHEATING" && !("fromPid" in kept.list[0]),
      "a report the Owner didn't dismiss is still there after a restart");
    owner2.say({ t: "unban", name: "BADC" });
    check(!!(await owner2.wait("unban_ok")), "the Owner unbans BADC");
    check((await status(PIDS.bad)).ban === 0, "BADC is no longer banned");
    // the name now belongs to another game (the banned one was put on again,
    // or someone else took the name): unbanning by name still lifts the ban
    owner2.say({ t: "ban", name: "BADC", mins: 0 });
    await owner2.wait("ban_ok");
    const again = await client("BADC", "d".repeat(32));
    await again.wait("you");
    owner2.say({ t: "unban", name: "BADC" });
    const u2 = await owner2.wait("unban_ok");
    check(!!u2 && (await status(PIDS.bad)).ban === 0, "unbanning by name works when another game now has that name");
    again.close();
    // by the player id from the Owner's own list, even under another name
    owner2.say({ t: "ban", name: "BADC", mins: 0 });   // the name is the newer game's now
    await owner2.wait("ban_ok");
    const banned2 = (await status("d".repeat(32))).ban !== 0;
    owner2.say({ t: "unban", name: "WRONG NAME", pid: "d".repeat(32) });
    check(banned2 && !!(await owner2.wait("unban_ok")) && (await status("d".repeat(32))).ban === 0, "unbanning by the player id from the Owner's list works");
    owner2.say({ t: "unban", name: "NOBODY" });
    const no = await owner2.wait("tool_no");
    check(!!no && no.why === "not_banned", "unbanning someone who isn't banned says so");
    // v0.22.31: trusted mods and the blue Ban Hammer
    const victim = await client("VICTIM", "e".repeat(32));
    await victim.wait("you");
    mod2.say({ t: "ban", name: "VICTIM", blue: true });
    const nt = await mod2.wait("tool_no");
    check(!!nt && nt.why === "not_trusted" && (await status("e".repeat(32))).ban === 0, "a plain mod's blue hammer does nothing");
    victim.say({ t: "trust", name: "VICTIM" });
    check(!(await victim.wait("mod", 400)), "a player can't make themselves a trusted mod");
    const na = await victim.wait("tool_no");
    check(!!na && na.why === "not_allowed", "and the server says so (no silence)");
    victim.say({ t: "ban", name: "MODB" });
    const na2 = await victim.wait("tool_no");
    check(!!na2 && na2.why === "not_allowed", "a player's ban gets a plain no too");
    owner2.say({ t: "trust", name: "MODB" });
    const tr = await mod2.wait("mod");
    check(!!tr && tr.on === true && tr.trusted === true && !!(await owner2.wait("trust_ok")), "the Owner makes MODB a trusted mod");
    mod2.say({ t: "ban", name: "VICTIM", blue: true });
    const vb = await victim.wait("banned");
    const bok = await mod2.wait("ban_ok");
    const note = await owner2.wait("ban_note");
    check(!!vb && vb.left > 23 * 3600000 && vb.left <= 24 * 3600000, "a trusted mod's blue hammer bans straight away, for a day");
    check(!!bok && bok.blue === true && !!note && note.from === "MODB" && note.name === "VICTIM", "the trusted mod hears it worked and the Owner is told who banned whom");
    mod2.say({ t: "ban", name: "LEO", blue: true });
    const no2 = await mod2.wait("tool_no");
    check(!!no2 && no2.why === "owner", "a trusted mod can't ban the Owner");
    const modx = await client("MODX", "f".repeat(32));
    await modx.wait("you");
    owner2.say({ t: "mod", name: "MODX" });
    await modx.wait("mod");
    await owner2.wait("mod_ok");
    // v0.22.32: another TRUSTED mod is safe from the blue hammer
    owner2.say({ t: "trust", name: "MODX" });
    await modx.wait("mod");
    await owner2.wait("trust_ok");
    await new Promise((r) => setTimeout(r, 3100));
    mod2.say({ t: "ban", name: "MODX", blue: true });
    const no3 = await mod2.wait("tool_no");
    check(!!no3 && no3.why === "trusted" && (await status("f".repeat(32))).ban === 0, "a trusted mod can't ban another trusted mod");
    // v0.22.32 (Leo: "make it so that blue hammers can ban mods"): a plain mod, yes
    owner2.say({ t: "untrust", name: "MODX" });
    await modx.wait("mod");
    await owner2.wait("trust_ok");
    await new Promise((r) => setTimeout(r, 3100));
    mod2.say({ t: "ban", name: "MODX", blue: true });
    const mb = await modx.wait("banned");
    check(!!mb && (await status("f".repeat(32))).ban > 0 && !!(await mod2.wait("ban_ok")), "a trusted mod's blue hammer bans a plain mod");
    await new Promise((r) => setTimeout(r, 3100));
    const v2 = await client("VICTIMB", "1".repeat(32));
    await v2.wait("you");
    owner2.say({ t: "ban", name: "VICTIMB", blue: true, mins: 0 });
    const ob = await owner2.wait("ban_ok");
    const left2 = (await status("1".repeat(32))).ban;
    check(!!ob && ob.blue === true && ob.mins === 1440 && left2 > 0, "the Owner's blue hammer bans straight away for a day too");
    owner2.inbox = owner2.inbox.filter((x) => x.t !== "lists");   // older copies sent when the Owner came on
    owner2.say({ t: "lists" });
    const ls = await owner2.wait("lists");
    check(!!ls && ls.mods.some((x) => x.name === "MODB" && x.trusted === true) && ls.mods.some((x) => x.name === "MODX" && !x.trusted), "the Owner's lists show who is trusted");
    owner2.say({ t: "untrust", name: "MODB" });
    const ut = await mod2.wait("mod");
    check(!!ut && ut.on === true && ut.trusted === false, "the Owner takes trusted away (MODB is still a mod)");
    await new Promise((r) => setTimeout(r, 3100));
    mod2.say({ t: "ban", name: "VICTIMB", blue: true });
    const nt2 = await mod2.wait("tool_no");
    check(!!nt2 && nt2.why === "not_trusted", "after that, the blue hammer does nothing");
    victim.close(); modx.close(); v2.close();
    owner2.say({ t: "unmod", name: "MODB" });
    const m2 = await mod2.wait("mod");
    check(m2 && m2.on === false, "the Owner takes mod away from MODB");
    owner2.close();
    mod2.close();
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch {}
  }
  console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
