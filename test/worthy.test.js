// Tests for Worthy (worthy.js): the Owner makes players worthy, the worthy
// lift the Storm Hammer, the Owner calls it back. Run with:  npm test
"use strict";
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const WebSocket = require("ws");
const W = require("../worthy");

let failed = 0;
function check(ok, what) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failed++;
}

const room = { code: "1", players: new Map() };
const mk = (id, owner) => { const w = { id, owner: !!owner, room, got: [] }; room.players.set(id, w); return w; };
const send = (w, m) => w.got.push(m);
const last = (w, t) => [...w.got].reverse().find((m) => m.t === t);
const owner = mk(1, true), amy = mk(2), bob = mk(3);

W.onMessage(amy, { t: "worthy", id: 3, on: true }, send);
check(!room.worthy.has(3) && last(amy, "tool_no").why === "not_allowed", "only the Owner can make someone worthy");
W.onMessage(owner, { t: "worthy", id: 2, on: true }, send);
check(room.worthy.has(2) && last(bob, "worthy").id === 2 && last(bob, "worthy").on === true, "the Owner makes Amy worthy and everyone hears");
W.onMessage(owner, { t: "worthy", id: 1, on: true }, send);
check(!room.worthy.has(1), "the Owner can't make himself worthy");
W.onMessage(bob, { t: "hlift", owner: 1 }, send);
check(!room.hammer && last(bob, "tool_no").why === "not_worthy", "Bob (not worthy) can't lift the hammer");
W.onMessage(amy, { t: "hlift", owner: 3 }, send);
check(!room.hammer, "a lift naming someone who isn't the Owner is refused");
W.onMessage(amy, { t: "hlift", owner: 1 }, send);
check(room.hammer && room.hammer.holder === 2 && last(owner, "hlift").by === 2, "Amy (worthy) lifts it and the Owner hears");
W.onMessage(bob, { t: "hdrop", at: [1, 2, 3], f: [0, 0, 1] }, send);
check(room.hammer.holder === 2, "only the holder can lay it down");
W.onMessage(amy, { t: "hdrop", at: [1, 2, 3], f: [0, 0, 1] }, send);
check(room.hammer.holder === 0 && last(bob, "hdrop").at[2] === 3, "Amy lays it down and everyone sees where");
W.onMessage(amy, { t: "hback" }, send);
check(!!room.hammer, "only the Owner can call it back");
W.onMessage(owner, { t: "hback" }, send);
check(!room.hammer && last(amy, "hback").from === 0 && last(amy, "hback").at[0] === 1, "the Owner calls it back from the ground");
W.onMessage(amy, { t: "hlift", owner: 1 }, send);
W.onMessage(owner, { t: "worthy", id: 2, on: false }, send);
check(!room.worthy.has(2) && !room.hammer && last(bob, "hback").from === 2, "taking Worthy away sends the hammer back to the Owner");
W.onMessage(owner, { t: "worthy", id: 3, on: true }, send);
W.onMessage(bob, { t: "hlift", owner: 1 }, send);
room.players.delete(3);
W.onLeave(room, bob, send);
check(!room.hammer && !room.worthy.has(3) && last(owner, "hback").from === 3, "the holder leaving sends it back to the Owner");
const cal = mk(4);
W.onMessage(owner, { t: "worthy", id: 4, on: true }, send);
W.onMessage(cal, { t: "hlift", owner: 1 }, send);
room.players.delete(1);
W.onLeave(room, owner, send);
check(!room.hammer && last(cal, "hback").gone === true, "the Owner leaving takes the hammer away");
const late = mk(5);
W.onEnter(room, late, send);
check(Array.isArray(last(late, "worthy_list").ids) && last(late, "worthy_list").ids.includes(4), "someone joining hears who's worthy");

// ---- live: the server only lets the confirmed Owner make anyone worthy
const PORT = 20000 + Math.floor(Math.random() * 1000);
const URL = `ws://127.0.0.1:${PORT}`;
function client() {
  return new Promise((res, rej) => {
    const ws = new WebSocket(URL);
    ws.inbox = [];
    ws.on("message", (d, bin) => { if (!bin) ws.inbox.push(JSON.parse(d.toString())); });
    ws.on("error", rej);
    ws.on("open", () => { ws.say = (m) => ws.send(JSON.stringify(m)); res(ws); });
  });
}
const wait = (ws, tt, ms = 2000) => new Promise((res) => {
  const t0 = Date.now();
  const look = () => {
    const i = ws.inbox.findIndex((m) => m.t === tt);
    if (i >= 0) return res(ws.inbox.splice(i, 1)[0]);
    if (Date.now() - t0 > ms) return res(null);
    setTimeout(look, 20);
  };
  look();
});

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(PORT), OWNER_KEY: "TESTKEY12345", DATA_FILE: path.join(os.tmpdir(), `sf-w-${process.pid}.json`) },
    stdio: "ignore",
  });
  await new Promise((r) => setTimeout(r, 600));
  try {
    const o = await client(), a = await client();
    o.say({ t: "owner", key: "TESTKEY12345" });
    check(!!(await wait(o, "owner_ok")), "the Owner's key is accepted");
    o.say({ t: "create", public: false });
    const jo = await wait(o, "joined");
    a.say({ t: "join", code: jo.code });
    const ja = await wait(a, "joined");
    const wl = await wait(a, "worthy_list");
    check(wl && Array.isArray(wl.ids) && wl.ids.length === 0, "joining a room tells you who's worthy (nobody yet)");
    a.say({ t: "worthy", id: ja.id, on: true });
    check((await wait(a, "tool_no")) !== null, "a normal player can't make himself worthy");
    a.say({ t: "hlift", owner: jo.id });
    const no = await wait(a, "tool_no");
    check(no && no.why === "not_worthy", "a normal player can't lift the hammer");
    o.say({ t: "worthy", id: ja.id, on: true });
    const w = await wait(a, "worthy");
    check(w && w.id === ja.id && w.on === true, "the Owner makes them worthy");
    a.say({ t: "hlift", owner: jo.id });
    const hl = await wait(o, "hlift");
    check(hl && hl.by === ja.id, "now they lift it, and the Owner hears");
    o.say({ t: "hback" });
    const hb = await wait(a, "hback");
    check(hb && hb.from === ja.id, "the Owner calls it back from their hand");
    for (const c of [o, a]) c.close();
  } finally {
    srv.kill();
  }
  console.log(failed ? `${failed} worthy test(s) FAILED` : "All worthy tests passed.");
  process.exit(failed ? 1 : 0);
})();
