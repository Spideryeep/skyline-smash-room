// Tests for how the room server tidies up names (Meta names keep their dots). Run with:  npm test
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
const DATA = path.join(os.tmpdir(), `sf-names-${process.pid}.json`);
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
  const srv = await startServer();
  try {
    const owner = await client("LEO", PIDS.owner);
    owner.say({ t: "owner", key: KEY });
    check(!!(await owner.wait("owner_ok")), "the Owner signs in");
    await client("spider8413.2022", PIDS.bad);
    await new Promise((r) => setTimeout(r, 200));
    owner.say({ t: "ban", name: "SPIDER8413.2022", mins: 1 });
    const ok = await owner.wait("ban_ok");
    check(!!ok && ok.name === "SPIDER8413.2022", "a Meta name keeps its dot and every number: " + (ok && ok.name));
    await client("cool_hero-name.long.name.over20", PIDS.mod);
    await new Promise((r) => setTimeout(r, 200));
    owner.say({ t: "ban", name: "COOL_HERO-NAME.LONG.", mins: 1 });
    const ok2 = await owner.wait("ban_ok");
    check(!!ok2 && ok2.name === "COOL_HERO-NAME.LONG.", "underscores and dashes stay, 20 letters at most: " + (ok2 && ok2.name));
    owner.say({ t: "ban", name: "<b>x</b>!", mins: 1 });
    const no = await owner.wait("tool_no");
    check(!!no && no.name === "BXB", "other symbols are still taken out: " + (no && no.name));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch {}
  }
  console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
  process.exit(failed ? 1 : 0);
}

main();
