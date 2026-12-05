// Be the Villain (game v0.22.33): the room server runs each villain room's
// rounds, so every headset agrees on the map, who the villain is, the clock
// and who has been caught, even when someone leaves half-way.
//
//   wait   fewer than 2 players: waiting for more
//   vote   everyone votes for a map (VOTE_MS); the most votes wins (a tie is
//          picked at random among the tied maps, no votes = a random map)
//   round  one random player is the villain; the rest are civilians and have
//          to survive ROUND_MS. v0.22.38 (Leo: "when the villain touches you,
//          you don't die, but it has to like kill you with the superpowers"):
//          each civilian has CIV_HP health; the villain's punches and powers
//          take it away ({t:"vhit"}), and at 0 they're caught. The starter
//          villain can't finish anyone with hits ("keep": they stay on 1):
//          it grabs a worn-down civilian and pulls them apart ({t:"vrip"}).
//   end    who won, for END_MS, then the next vote
//
// The game sends {t:"vvote", map}, {t:"vhit", id, dmg, keep, v} and
// {t:"vrip", id} (v0.22.38; the old touch catch {t:"vcatch"} is gone). The
// civilian hit gets {t:"vhurt", by, dmg, v} to be knocked about; everyone gets
// {t:"vripped", id} to see them burst. The server sends
// {t:"vstate", ...} to everyone in the room whenever anything changes, and to
// a player as they join.

const VOTE_MS = 20 * 1000;
const ROUND_MS = 3 * 60 * 1000;
const END_MS = 8 * 1000;
const MAPS = 4;            // the game's map list has this many entries
const MIN_PLAYERS = 2;
const CIV_HP = 6;           // v0.22.38: a civilian's health each round
const MAX_HIT = 3;          // the most one hit takes away
const RIP_HP = 2;           // worn down this far: the starter villain can pull them apart
const HIT_GAP_MS = 300;     // one hit per civilian this often

function fresh() {
  return { phase: "wait", votes: new Map(), map: -1, villain: 0, lastVillain: 0, caught: new Set(), endsAt: 0, win: "", round: 0, hp: new Map(), hitAt: new Map() };
}

function state(room) {
  if (!room.v) room.v = fresh();
  return room.v;
}

function packet(room, now) {
  const v = state(room);
  const votes = {};
  for (const [id, m] of v.votes) votes[id] = m;
  const hp = {};
  for (const [id, h] of v.hp) hp[id] = h;
  return {
    t: "vstate", phase: v.phase, map: v.map, villain: v.villain,
    left_ms: v.endsAt ? Math.max(0, v.endsAt - now) : 0,
    round_ms: ROUND_MS, caught: [...v.caught], votes, win: v.win, round: v.round,
    hp, hp_max: CIV_HP, rip_hp: RIP_HP,
  };
}

function tell(room, send, now) {
  const p = packet(room, now);
  for (const [, ws] of room.players) send(ws, p);
}

function civilians(room) {
  const v = state(room);
  return [...room.players.keys()].filter(id => id !== v.villain);
}

function startVote(room, now) {
  const v = state(room);
  v.phase = "vote";
  v.votes.clear();
  v.map = -1;
  v.villain = 0;
  v.caught.clear();
  v.hp.clear();
  v.win = "";
  v.endsAt = now + VOTE_MS;
}

function startRound(room, now) {
  const v = state(room);
  // the map with the most votes
  const count = new Array(MAPS).fill(0);
  for (const [id, m] of v.votes) if (room.players.has(id)) count[m]++;
  const top = Math.max(...count);
  const best = [];
  for (let i = 0; i < MAPS; i++) if (count[i] === top) best.push(i);
  v.map = best[Math.floor(Math.random() * best.length)];
  // a random villain, not the same one twice in a row when there's a choice
  let ids = [...room.players.keys()];
  if (ids.length > 1) ids = ids.filter(id => id !== v.lastVillain);
  v.villain = ids[Math.floor(Math.random() * ids.length)];
  v.lastVillain = v.villain;
  v.caught.clear();
  v.hp.clear();
  v.hitAt.clear();
  for (const id of room.players.keys()) if (id !== v.villain) v.hp.set(id, CIV_HP);
  v.win = "";
  v.round++;
  v.phase = "round";
  v.endsAt = now + ROUND_MS;
}

function endRound(room, win, now) {
  const v = state(room);
  v.phase = "end";
  v.win = win;
  v.endsAt = now + END_MS;
}

// Everyone still free has been caught (or left): the villain wins.
function checkCaught(room, now) {
  const v = state(room);
  if (v.phase !== "round") return false;
  const free = civilians(room).filter(id => !v.caught.has(id));
  if (free.length === 0) {
    endRound(room, "villain", now);
    return true;
  }
  return false;
}

function onEnter(room, ws, send, now = Date.now()) {
  if (room.mode !== "villain") return;
  const v = state(room);
  if (v.phase === "round") {
    // a player who joins half-way watches until the next round
    v.caught.add(ws.id);
  } else if (v.phase === "wait" && room.players.size >= MIN_PLAYERS) {
    startVote(room, now);
  }
  tell(room, send, now);
}

function onLeave(room, ws, send, now = Date.now()) {
  if (room.mode !== "villain" || !room.v) return;
  const v = room.v;
  v.votes.delete(ws.id);
  v.caught.delete(ws.id);
  v.hp.delete(ws.id);
  if (v.phase === "round") {
    if (ws.id === v.villain) endRound(room, "civilians", now);
    else checkCaught(room, now);
  } else if (v.phase === "vote" && room.players.size < MIN_PLAYERS) {
    v.phase = "wait";
    v.endsAt = 0;
  }
  // the last one out: start clean, so the next visitor never lands in an old round
  if (room.players.size === 0) { room.v = fresh(); return; }
  tell(room, send, now);
}

function onMessage(ws, m, send, now = Date.now()) {
  const room = ws.room;
  if (!room || room.mode !== "villain") return;
  const v = state(room);
  if (m.t === "vvote") {
    const map = Number(m.map);
    if (v.phase !== "vote" || !Number.isInteger(map) || map < 0 || map >= MAPS) return;
    v.votes.set(ws.id, map);
    tell(room, send, now);
  } else if (m.t === "vhit" || m.t === "vrip") {
    // only the villain, only civilians still free in this room
    const id = Number(m.id);
    if (v.phase !== "round" || ws.id !== v.villain || id === v.villain || !room.players.has(id) || v.caught.has(id)) return;
    let hp = v.hp.has(id) ? v.hp.get(id) : CIV_HP;
    if (m.t === "vrip") {
      // pulled apart: only once they're worn down
      if (hp > RIP_HP) return;
      v.hp.set(id, 0);
      v.caught.add(id);
      for (const [, other] of room.players) send(other, { t: "vripped", id, by: ws.id });
    } else {
      if (now - (v.hitAt.get(id) || 0) < HIT_GAP_MS) return;
      v.hitAt.set(id, now);
      let dmg = Math.round(Number(m.dmg));
      if (!Number.isFinite(dmg)) return;
      dmg = Math.max(1, Math.min(MAX_HIT, dmg));
      hp = Math.max(m.keep ? Math.min(hp, 1) : 0, hp - dmg);
      v.hp.set(id, hp);
      const vel = Array.isArray(m.v) && m.v.length === 3 ? m.v.map(n => Math.max(-30, Math.min(30, Number(n) || 0))) : [0, 0, 0];
      send(room.players.get(id), { t: "vhurt", by: ws.id, dmg, v: vel, hp });
      if (hp <= 0) v.caught.add(id);
    }
    checkCaught(room, now);
    tell(room, send, now);
  }
}

// Called every half second: moves rooms on when their clock runs out.
function tick(rooms, send, now = Date.now()) {
  for (const room of rooms.values()) {
    if (room.mode !== "villain" || room.players.size === 0) continue;
    const v = state(room);
    if (v.phase === "wait") {
      if (room.players.size >= MIN_PLAYERS) { startVote(room, now); tell(room, send, now); }
      continue;
    }
    if (!v.endsAt || now < v.endsAt) continue;
    if (v.phase === "vote") {
      if (room.players.size < MIN_PLAYERS) { v.phase = "wait"; v.endsAt = 0; }
      else startRound(room, now);
    } else if (v.phase === "round") {
      endRound(room, "civilians", now);
    } else if (v.phase === "end") {
      if (room.players.size >= MIN_PLAYERS) startVote(room, now);
      else { v.phase = "wait"; v.endsAt = 0; v.villain = 0; v.caught.clear(); }
    }
    tell(room, send, now);
  }
}

module.exports = { onEnter, onLeave, onMessage, tick, VOTE_MS, ROUND_MS, END_MS, MAPS, MIN_PLAYERS, CIV_HP, MAX_HIT, RIP_HP, HIT_GAP_MS };
