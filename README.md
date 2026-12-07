# Skyline Smash room server

This small program runs the online rooms for Skyline Smash VR: public rooms,
private rooms and room codes. It runs free on Render.

## Put it online (about 5 minutes, works from a phone)

1. Put these files in a GitHub repository (Claude can do this for you once
   your GitHub is connected).
2. Go to render.com and tap **Get Started**. Sign up with **GitHub**. It's free.
3. Tap **New +** and pick **Blueprint**.
4. Pick the **skyline-smash-rooms** repository, then tap **Apply**.
   Render reads `render.yaml` and sets everything up on the free plan.
5. Wait for it to say **Live**. Copy the address at the top. It looks like
   `https://skyline-smash-rooms-abcd.onrender.com`.
6. Open that address in a browser. You should see
   "Skyline Smash room server is running."
7. Send the address to Claude, who builds it into the game.

## Good to know
- On the free plan the server falls asleep after about 15 minutes with
  nobody connected. The first player in then waits up to a minute while it
  wakes up; the game keeps trying by itself.
- Up to 8 heroes per room. Codes are 4 digits.
- The server only passes game messages between players in the same room. It
  keeps no accounts and saves nothing.

## Run it on a computer
```
npm install
npm start
```
It listens on port 8080 (or `$PORT`).

## Early Access badge

While early access is on, every player who joins gets the Early Access badge
in the game, and keeps it forever. It is on by default.

To end early access:

1. Open the room service on Render and go to **Environment**.
2. Add the variable `EARLY_ACCESS` with the value `off`, then **Save**.
3. Render restarts the server. From then on nobody new gets the badge;
   players who already have it keep it.

To turn it back on, change the value to `on` (or delete the variable).

## Owner check

The room server decides who the Owner is, so the Owner APK on its own gives
no owner powers in a room.

1. Open the room service on Render and go to **Environment**.
2. Add the variable `OWNER_KEY` with a secret key of at least 8 letters and
   numbers, then **Save**. Keep the key to yourself: don't put it in this repo,
   the game's source or any APK.
3. Click **Manual Deploy**, then **Deploy latest commit**, so the server with
   the owner check runs.
4. On the Quest, in the Owner APK, open Leo's Computer, press OPTIONS, then 5
   (OWNER KEY), type the key and press ENTER. It's saved on the headset.
5. Join a room. "OWNER CONFIRMED BY THE ROOM SERVER" means it worked.

Without `OWNER_KEY` nobody is the Owner in rooms. After 5 wrong keys a
connection stops being listened to until it reconnects.

Later, for the Meta store version, the game can prove who you are with your
Meta user id instead. That needs `META_APP_ID`, `META_APP_SECRET` and
`OWNER_META_ID` on Render. Set `META_APP_SECRET` only there, never in a file.

## Bans and mods

The room server keeps the ban list and the mod list, so a ban works in every
room, not just the one it happened in.

- The Owner can ban, unban, make mods and take mod away.
- A mod has the Ban Hammer only. A mod's ban is a request: it waits for the
  Owner to say yes (and pick how long) before anyone is banned.
- Nobody can ban the Owner.
- Trusted mods (game v0.22.31): the Owner can make a mod a trusted mod
  (`trust` / `untrust`). A trusted mod's blue Ban Hammer bans straight away
  for one day, with no wait for the Owner, at most once every 3 seconds. It
  can't ban the Owner or another trusted mod (from game v0.22.32 it can ban
  plain mods), and the Owner is told who banned whom. The Owner's own blue
  hammer bans for a day too. The mod list saves who is trusted.
- A ban or mod tool from someone who isn't the Owner or a mod gets a plain
  `tool_no` with `why: "not_allowed"` (v0.22.32; before, it got no answer).
- A player on an old version of the game (from before bans) has no player id,
  so they can't be banned for good. The Owner's ban kicks them out of the room
  instead and keeps their connection out of that room for 10 minutes. A mod is
  told that player has an old version.
- The lists are saved in `lists.json` on the server. Render's free plan wipes
  that file when the server restarts, so the Owner's game keeps a copy and puts
  it back the next time the Owner is confirmed.

To check that Render runs this version, open your server address with
`/rooms` on the end. The text should include `"bans":true`.

## Player reports

Anyone in a room can report another player in the same room from the game
(the ROOM BOARD on the apartment wall: REPORT A PLAYER, pick who, pick why).

- The server keeps each report: who reported whom, the reason (one of five
  set reasons, no typed text), the room and the time. It keeps the newest 100
  in `lists.json`.
- The Owner gets each report as it comes in, and every waiting report when
  they're next confirmed as the Owner. They show under REPORTS in the Owner
  Menu, where the Owner can ban that player or dismiss the report.
- One report every 5 seconds per player, and reporting the same player again
  within 10 minutes doesn't make a second report.

To check that Render runs this version, the `/rooms` text should include
`"reports":true`.

## Be the Villain (game v0.22.33)

Villain rooms are separate from normal rooms: a player who presses BE THE
VILLAIN goes to a villain room with space (or a new one), and normal players
never land in one. The server runs each villain room's rounds so every
headset agrees:

- **wait:** fewer than 2 players.
- **vote:** 20 seconds to vote for one of 4 maps. Most votes wins; a tie is
  picked at random, no votes means a random map.
- **round:** a random player is the villain (not the same one twice in a
  row when there's a choice) and has 3 minutes to catch everyone. Only the
  villain's catches count, once per civilian. The civilians win when the
  clock runs out or the villain leaves; the villain wins by catching
  everyone. A player who joins half-way watches until the next round.
- **end:** the result for 8 seconds, then the next vote.

`/rooms` shows each room's mode. After this update, redeploy the server on
Render (see below) or BE THE VILLAIN puts players in normal rooms.

## Privacy policy

The server shows the game's privacy policy at `https://skyline-smash-room.onrender.com/privacy` (the text is in `privacy.html`). Use that address in the Meta store listing's Privacy Policy box. To put your contact email on it: Render, the skyline-smash-room service, **Environment**, add `PRIVACY_EMAIL` with the email address, and save. Until then `/privacy` shows a red "Privacy policy not set up yet" error page (never a placeholder), and the server log says `PRIVACY_EMAIL is not set`. The email appears in the policy's Deleting your information section and in Contact. If the game starts collecting anything new, update `privacy.html` and the date at the top.

## Website

The server is also the game's website: open `https://skyline-smash-room.onrender.com/` in a browser and you get the Superforce VR homepage (logo, pictures, what the game is, a link to the privacy policy and the same contact email as `PRIVACY_EMAIL`). Use that address in the Meta store listing's Website box. The page is `site/index.html` and its pictures are in `site/`. The old "server is running" line is still at `/status`.

## Update the server on Render

Render runs whatever is in the GitHub repository. After Claude pushes a change:

1. Open dashboard.render.com and tap the **skyline-smash-rooms** service.
2. Look at **Events**. If the newest deploy shows the latest commit message
   and says **Deploy live**, you're done: Render did it by itself.
3. If not, tap **Manual Deploy**, then **Deploy latest commit**, and wait
   until it says **Live** (a minute or two).
4. Check: open your server address with `/rooms` on the end and look for
   `"bans":true`.

Your Environment settings (`OWNER_KEY`, `EARLY_ACCESS` and so on) stay as they
are; a deploy doesn't change them.

## Tests

```
npm install
npm test
```
The test starts its own copy of the server with a made-up key and checks the
Owner check, bans, mod requests, trusted mods and the blue hammer, unbans and
that the lists survive a restart.
