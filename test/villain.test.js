// Tests for Be the Villain rounds (villain.js), with a made-up clock, plus a
// live check that villain players get their own rooms. Run with:  npm test
"use strict";
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const WebSocket = require("ws");
const V = require("../villain");

let failed = 0;
function check(ok, what) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failed++;
}

// ---- the round machine, with fake players and a fake clock
function fakeRoom(ids) {
  const room = { code: "1234", public: true, mode: "villain", players: new Map() };
  for (const id of ids) room.players.set(id, { id, room, got: [] });
  return room;
}
const sent = [];
const send = (ws, m) => { ws.got.push(m); sent.push(m); };
const last = (ws) => ws.got[ws.got.length - 1];

let t = 1000000;
const room = fakeRoom([2]);
V.onEnter(room, room.players.get(2), send, t);
check(last(room.players.get(2)).phase === "wait", "one player waits for more");
room.players.set(3, { id: 3, room, got: [] });
V.onEnter(room, room.players.get(3), send, t);
check(room.v.phase === "vote", "a second player starts the map vote");
check(last(room.players.get(3)).left_ms === V.VOTE_MS, "the vote lasts 20 seconds");
V.onMessage(room.players.get(2), { t: "vvote", map: 2 }, send, t);
V.onMessage(room.players.get(3), { t: "vvote", map: 2 }, send, t);
V.onMessage(room.players.get(3), { t: "vvote", map: 9 }, send, t);
check(room.v.votes.get(3) === 2, "a vote for a map that doesn't exist is ignored");
t += V.VOTE_MS + 1;
V.tick(new Map([["1234", room]]), send, t);
check(room.v.phase === "round" && room.v.map === 2, "the map with the most votes is played");
const villain = room.v.villain;
const civ = villain === 2 ? 3 : 2;
check([2, 3].includes(villain), "one of the players is the villain");
check(last(room.players.get(2)).round_ms === 3 * 60 * 1000, "a round lasts 3 minutes");
V.onMessage(room.players.get(civ), { t: "vcatch", id: villain }, send, t);
check(room.v.caught.size === 0, "a civilian can't catch anyone");
V.onMessage(room.players.get(villain), { t: "vcatch", id: civ }, send, t);
check(room.v.phase === "end" && room.v.win === "villain", "the villain catching everyone wins");
t += V.END_MS + 1;
V.tick(new Map([["1234", room]]), send, t);
check(room.v.phase === "vote", "after the result comes the next vote");
t += V.VOTE_MS + 1;
V.tick(new Map([["1234", room]]), send, t);
check(room.v.phase === "round" && room.v.villain === civ, "the villain changes from round to round");
t += V.ROUND_MS + 1;
V.tick(new Map([["1234", room]]), send, t);
check(room.v.phase === "end" && room.v.win === "civilians", "surviving the clock: the civilians win");
// villain leaving mid-round
t += V.END_MS + V.VOTE_MS + 2;
V.tick(new Map([["1234", room]]), send, t);
V.tick(new Map([["1234", room]]), send, t + V.VOTE_MS + 1);
const vill = room.v.villain;
const quitter = room.players.get(vill);
room.players.delete(vill);
V.onLeave(room, quitter, send, t + V.VOTE_MS + 2);
check(room.v.phase === "end" && room.v.win === "civilians", "the villain leaving hands the civilians the win");
// a player who joins half-way watches until the next round
const r2 = fakeRoom([5, 6]);
V.onEnter(r2, r2.players.get(5), send, t);
V.tick(new Map([["x", r2]]), send, t);
V.tick(new Map([["x", r2]]), send, t + V.VOTE_MS + 1);
r2.players.set(7, { id: 7, room: r2, got: [] });
V.onEnter(r2, r2.players.get(7), send, t + V.VOTE_MS + 2);
check(r2.v.caught.has(7) && r2.v.phase === "round", "joining half-way: you watch until the next round");
// a normal room is left alone
const free = fakeRoom([8, 9]);
free.mode = "free";
V.onEnter(free, free.players.get(8), send, t);
V.tick(new Map([["f", free]]), send, t);
check(!free.v, "normal rooms have no villain rounds");

// ---- live: villain players get villain rooms, others normal ones
const PORT = 19000 + Math.floor(Math.random() * 1000);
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
    env: { ...process.env, PORT: String(PORT), OWNER_KEY: "TESTKEY12345", DATA_FILE: path.join(os.tmpdir(), `sf-v-${process.pid}.json`) },
    stdio: "ignore",
  });
  await new Promise((r) => setTimeout(r, 600));
  try {
    const a = await client(), b = await client(), c = await client();
    a.say({ t: "random", mode: "villain" });
    const ja = await wait(a, "joined");
    b.say({ t: "random", mode: "villain" });
    const jb = await wait(b, "joined");
    c.say({ t: "random" });
    const jc = await wait(c, "joined");
    check(ja && ja.mode === "villain" && jb && jb.code === ja.code, "two villain players end up in the same villain room");
    check(jc && jc.mode === "free" && jc.code !== ja.code, "a normal player goes to a normal room");
    let st = null;
    for (let k = 0; k < 4 && !(st && st.phase === "vote"); k++) st = await wait(b, "vstate");
    check(st && st.phase === "vote", "the villain room starts the map vote with two players");
    a.say({ t: "vvote", map: 1 });
    const sv = await wait(b, "vstate");
    check(sv && sv.votes && Object.values(sv.votes).includes(1), "votes reach everyone in the room");
    for (const w of [a, b, c]) w.close();
  } finally {
    srv.kill();
  }
  console.log(failed ? `${failed} villain test(s) FAILED` : "All villain tests passed.");
  process.exit(failed ? 1 : 0);
})();
