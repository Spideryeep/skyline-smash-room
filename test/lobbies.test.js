// Tests for v0.22.55 public lobbies: 24 players a room, RANDOM fills the
// busiest public room with space, and a 25th player gets a new public room.
// Run with: npm test (starts its own copy of the server on a spare port).
"use strict";
const { spawn } = require("child_process");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");
const http = require("http");

const PORT = 19000 + Math.floor(Math.random() * 1000);
const URL = `ws://127.0.0.1:${PORT}`;
let failed = 0;
function check(ok, what) { console.log(`${ok ? "PASS" : "FAIL"}  ${what}`); if (!ok) failed++; }

function startServer() {
  const srv = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(PORT), OWNER_KEY: "", DATA_FILE: path.join(os.tmpdir(), `sf-lobby-${process.pid}.json`) },
    stdio: "ignore",
  });
  return new Promise((res) => setTimeout(() => res(srv), 600));
}

function client(i) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(URL);
    ws.inbox = [];
    ws.on("message", (d, bin) => { if (!bin) ws.inbox.push(JSON.parse(d.toString())); });
    ws.on("error", rej);
    ws.on("open", () => {
      ws.say = (m) => ws.send(JSON.stringify(m));
      ws.wait = async (t, ms = 3000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          const hit = ws.inbox.find((m) => m.t === t);
          if (hit) { ws.inbox.splice(ws.inbox.indexOf(hit), 1); return hit; }
          await new Promise((r) => setTimeout(r, 20));
        }
        return null;
      };
      ws.say({ t: "me", pid: (i + 1).toString(16).padStart(32, "0"), name: "P" + i });
      res(ws);
    });
  });
}

async function main() {
  const srv = await startServer();
  const all = [];
  try {
    const codes = [];
    for (let i = 0; i < 25; i++) {
      const c = await client(i);
      all.push(c);
      c.say({ t: "random" });
      const j = await c.wait("joined");
      codes.push(j ? j.code : null);
      if (i === 0) check(j && j.max === 24, "a room holds 24 players");
    }
    const first = codes[0];
    check(codes.slice(0, 24).every((c) => c === first), "the first 24 players all go into the same public lobby");
    check(codes[24] && codes[24] !== first, "the 25th player gets a new public lobby");
    // someone leaves the full lobby: the next player fills that gap (busiest first)
    all[3].say({ t: "leave" });
    await new Promise((r) => setTimeout(r, 200));
    const n = await client(30);
    all.push(n);
    n.say({ t: "random" });
    const j2 = await n.wait("joined");
    check(j2 && j2.code === first, "a free place in the busier lobby is filled first");
    const st = await new Promise((res) => http.get(`http://127.0.0.1:${PORT}/rooms`, (r) => { let b = ""; r.on("data", (c) => (b += c)); r.on("end", () => res(JSON.parse(b))); }));
    check(st && st.max === 24, "the server's /rooms page says 24 a room");
    const code = first;
    const x = await client(31);
    all.push(x);
    x.say({ t: "join", code });
    const e = await x.wait("error");
    check(e && e.why === "room_full", "joining a full lobby by its code says it's full");
  } finally {
    for (const c of all) try { c.close(); } catch {}
    srv.kill();
  }
  console.log(failed ? `${failed} FAILED` : "all lobby tests passed");
  process.exit(failed ? 1 : 0);
}
main();
