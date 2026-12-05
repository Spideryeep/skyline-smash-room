// Worthy (v0.22.35): the Owner touches a player and presses X to make them
// worthy. A worthy player can lift the Owner's Storm Hammer when it lies on
// the ground. The server is the referee: only the Owner can make anyone
// worthy or call the hammer back, and only a worthy player can lift it.
//
// Per room:  room.worthy  Set of player ids
//            room.hammer  null, or { owner, holder, at }  (holder 0 = lying
//                         on the ground at `at` = [x, y, z, fx, fy, fz])
"use strict";

function everyone(room, send, msg) {
  for (const [, w] of room.players) send(w, msg);
}

function nums(a, n) {
  if (!Array.isArray(a) || a.length < n) return null;
  const out = [];
  for (let i = 0; i < n; i++) {
    const v = Number(a[i]);
    if (!Number.isFinite(v) || Math.abs(v) > 1e6) return null;
    out.push(Math.round(v * 100) / 100);
  }
  return out;
}

// The hammer flies back to its Owner (or just goes, when the Owner has gone).
function back(room, send, gone) {
  const h = room.hammer;
  if (!h) return;
  room.hammer = null;
  const msg = { t: "hback", from: h.holder || 0, owner: h.owner };
  if (h.holder === 0 && h.at) msg.at = h.at.slice(0, 3);
  if (gone) msg.gone = true;
  everyone(room, send, msg);
}

function onMessage(ws, m, send) {
  const room = ws.room;
  if (!room) return;
  if (!room.worthy) room.worthy = new Set();
  switch (m.t) {
    case "worthy": {
      if (!ws.owner) return send(ws, { t: "tool_no", why: "not_allowed", name: "" });
      const id = Number(m.id);
      const t = room.players.get(id);
      if (!t || t === ws || t.owner) return;
      const on = m.on === true;
      if (on) room.worthy.add(id);
      else room.worthy.delete(id);
      everyone(room, send, { t: "worthy", id, on });
      if (!on && room.hammer && room.hammer.holder === id) back(room, send, false);
      break;
    }
    case "hlift": {
      const owner = Number(m.owner);
      const o = room.players.get(owner);
      if (!room.worthy.has(ws.id) || !o || !o.owner) return send(ws, { t: "tool_no", why: "not_worthy", name: "" });
      if (room.hammer && room.hammer.holder !== 0) return send(ws, { t: "tool_no", why: "held", name: "" });
      room.hammer = { owner, holder: ws.id, at: null };
      everyone(room, send, { t: "hlift", by: ws.id, owner });
      break;
    }
    case "hdrop": {
      const h = room.hammer;
      if (!h || h.holder !== ws.id) return;
      const at = nums(m.at, 3), f = nums(m.f, 3);
      if (!at || !f) return;
      h.holder = 0;
      h.at = at.concat(f);
      everyone(room, send, { t: "hdrop", by: ws.id, owner: h.owner, at, f });
      break;
    }
    case "hback": {
      if (!ws.owner || !room.hammer || room.hammer.owner !== ws.id) return;
      back(room, send, false);
      break;
    }
  }
}

// Someone new in the room: who's worthy, and where the lent hammer is.
function onEnter(room, ws, send) {
  if (!room.worthy) room.worthy = new Set();
  send(ws, { t: "worthy_list", ids: [...room.worthy], hammer: room.hammer || null });
}

function onLeave(room, ws, send) {
  if (room.worthy) room.worthy.delete(ws.id);
  const h = room.hammer;
  if (!h) return;
  if (h.owner === ws.id) back(room, send, true);
  else if (h.holder === ws.id) back(room, send, false);
}

module.exports = { onMessage, onEnter, onLeave };
