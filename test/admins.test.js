// Tests for the room server's admins (v0.22.38). Run with:  npm test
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
const DATA = path.join(os.tmpdir(), `sf-admins-${process.pid}.json`);
const URL = `ws://127.0.0.1:${PORT}`;
const PIDS = { owner: "a".repeat(32), friend: "e".repeat(32), other: "f".repeat(32) };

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
    check(!!(await owner.wait("owner_ok")), "the Owner is confirmed");
    owner.say({ t: "create", public: false });
    const code = (await owner.wait("joined")).code;
    const friend = await client("BESTIE", PIDS.friend);
    const other = await client("OTHER", PIDS.other);
    const y0 = await friend.wait("you");
    check(y0 && y0.admin === false, "a new player is not an admin");
    friend.say({ t: "join", code });
    other.say({ t: "join", code });
    await friend.wait("joined"); await other.wait("joined");

    other.say({ t: "admin", name: "BESTIE" });
    const no1 = await other.wait("tool_no");
    check(no1 && no1.why === "not_allowed", "a player who isn't the Owner can't give admin");

    owner.say({ t: "admin", name: "BESTIE" });
    check(!!(await owner.wait("admin_ok")), "the Owner gives BESTIE admin");
    const a1 = await friend.wait("admin");
    const ok1 = await friend.wait("owner_ok");
    check(a1 && a1.on === true && ok1 && ok1.how === "admin", "BESTIE is told they're an admin and an Owner");
    let ow = null;
    for (let k = 0; k < 4 && !(ow && ow.ids.length === 2); k++) ow = await other.wait("owners");
    check(ow && ow.ids.length === 2, "the room sees two Owners");

    friend.say({ t: "admin", name: "OTHER" });
    const no2 = await friend.wait("tool_no");
    check(no2 && no2.why === "not_allowed", "an admin can't give admin");
    friend.say({ t: "ban", name: "LEO", mins: 0 });
    const no3 = await friend.wait("tool_no");
    check(no3 && no3.why === "owner", "an admin can't ban the Owner");
    friend.say({ t: "ban", name: "OTHER", mins: 10 });
    check(!!(await friend.wait("ban_ok")) && !!(await other.wait("banned")), "an admin can ban like the Owner");
    other.close();
    const mod = await client("MODX", "9".repeat(32));
    owner.say({ t: "mod", name: "MODX" }); await mod.wait("mod");
    mod.say({ t: "ban", name: "BESTIE", blue: true });
    // a plain mod's blue hammer is "not_trusted"; make them trusted and try again
    await mod.wait("tool_no");
    owner.say({ t: "trust", name: "MODX" }); await mod.wait("mod");
    await new Promise((r) => setTimeout(r, 3100));
    mod.say({ t: "ban", name: "BESTIE", blue: true });
    const no4 = await mod.wait("tool_no");
    check(no4 && no4.why === "owner", "a trusted mod can't ban an admin");
    mod.close();

    // saved for good: restart the server, BESTIE comes back an admin
    friend.close();
    srv.kill();
    await new Promise((r) => setTimeout(r, 300));
    srv = await startServer();
    const f2 = await client("BESTIE", PIDS.friend);
    const y1 = await f2.wait("you");
    const ok2 = await f2.wait("owner_ok");
    await f2.wait("admin");
    check(y1 && y1.admin === true && ok2 && ok2.how === "admin", "after a restart BESTIE is still an admin");
    const o2 = await client("LEO", PIDS.owner);
    o2.say({ t: "owner", key: KEY });
    await o2.wait("owner_ok");
    const l = await o2.wait("lists");
    check(l && Array.isArray(l.admins) && l.admins.length === 1 && l.admins[0].name === "BESTIE", "the Owner's lists show BESTIE as an admin");

    o2.say({ t: "unadmin", name: "BESTIE" });
    check(!!(await o2.wait("admin_ok")), "the Owner removes admin");
    const a2 = await f2.wait("admin");
    check(a2 && a2.on === false, "BESTIE is told they're not an admin any more");
    f2.say({ t: "ban", name: "LEO", mins: 0 });
    const no5 = await f2.wait("tool_no");
    check(no5 && no5.why === "not_allowed", "and can't use Owner tools now");
    f2.close(); o2.close();
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch {}
  }
  console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
