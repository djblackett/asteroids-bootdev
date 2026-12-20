# AI teammates for online co-op

The host of a **private co-op room** can fill empty seats with AI teammates, so one person can playtest real online multiplayer
(server-authoritative, snapshots, prediction, revives) without finding three other people. Any mix of people and bots works, up to the
room's four seats: one person and three bots, two and two, three and one, or four people and none.

**Status:** works locally and on a LAN, on the `feature/online-multiplayer` branch. Not merged, not deployed. The production host
offers no bots unless it is started with `MP_BOTS=1`.

This document: [how to use it](#using-it) · [architecture](#architecture) · [who may have bots](#authorization) ·
[lifecycle](#lifecycle-and-cleanup) · [behaviour](#how-the-bot-plays) · [simulated networks](#simulated-networks-development-only) ·
[resources](#resources) · [limitations](#limitations) · [manual testing](#manual-testing) · [tests](#tests).

## Using it

```bash
MP_BOTS=1 npm run mp:server                       # a server that offers bots (builds dist-mp/server.js, listens on :8790)
npm run dev                                       # the game (dev builds show ONLINE on the title screen)
```

LAN: `npm run build`, then `MP_BOTS=1 MP_STATIC=dist npm run mp:server` and open `http://<this machine's IP>:8790/`.

In the game: **ONLINE** → name → switch **LISTED** to **PRIVATE** → **CREATE ROOM**. The lobby has **+ ADD BOT**. Each press seats one
bot (named `BOT Nova`, `BOT Bolt`, ...) with a purple **BOT** tag; **REMOVE** beside a bot sends it away. **START** as usual. Bots
can be added and removed while a round is on (from the lobby panel between rounds, or the pause menu with Esc). In play, every bot's
name tag, the scoreboard and the kill feed say `BOT ...`; the results list tags them too.

| Setting (environment of `npm run mp:server`) | Default | |
| --- | --- | --- |
| `MP_BOTS` | off | `1` lets the host of a private co-op room add bots. Off: the lobby shows nothing and `addbot` is refused (`bots_disabled`). |
| `MP_BOTS_PER_ROOM` | `3` | Most bots in one room (the seats still limit it: 4 seats, so one person's room can hold 3). |
| `MP_BOTS_MAX` | `12` | Bots on the whole server. |
| `MP_BOT_NET` | off | `1`: development only. Also lets the host give a bot a simulated network from `lab/presets.json` ([below](#simulated-networks-development-only)). Run from the project directory. |

`/health` gains `bots` (seated now) and, with bots on, `botLoad` (`active`, `added`, `removed`, `reconnects`, and the CPU they have used).
The one-line stats log shows `bots=N`.

## Architecture

A bot is a **headless client of the ordinary protocol**, living in the server process on an **in-memory connection**. It is not a
special kind of player and has no access to anything a browser lacks.

```text
host (browser)  --addbot-->  GameServer.dispatch  -->  BotManager.add()  (checks, below)
                                                          │ creates
   BotClient  (src/net/bots)                              ▼
   hello, join <the one room>,      frames as text    Session  (the same class a socket gets)
   ack snapshots, 1 input/tick  <===================>   receive() -> parse -> rate limit -> strikes -> dispatch
   brain: snapshot -> controls     in-memory transport    send()    -> Outbound ('fresh' pacing, acks) -> snapshot frames
```

- **`src/net/bots/botClient.ts`** is the client. It says `hello`, joins the one room it was made for, acknowledges every snapshot it
  is sent (`a` on its input batches, `ack` alone when it has nothing to fly), pings every 2 s, and sends **one numbered input command
  per server tick in batches of two** (the browser's cadence). It reads a snapshot only when it is about to decide (every 2 ticks,
  one per snapshot), and lets go of its controls if snapshots stop for 600 ms, as the browser does.
- **`src/net/bots/brain.ts`** turns a decoded snapshot into a `PlayerInput`. Pure: the same snapshots and seed give the same controls.
- **`src/net/bots/geometry.ts`** holds the heading helpers; the lab's stress bot (`lab/web/bot.ts`) now imports them from here too.
- **`src/net/server/botManager.ts`** (the server side) decides who may have bots, creates the connection and the client, steps the
  clients once per tick (after the rooms, so each bot reads the snapshot it was just sent), reconnects a bot whose connection drops
  and ends bots with their rooms.
- **`Room`** knows a member is a bot (`Member.bot`, set by the server from how the connection was made, never from anything a client
  says). It matters in three places: a bot is never the host, a bot pressing controls is not "somebody playing", and a room with no
  people left is over.

**What the bot cannot do**, enforced rather than promised:

- It never gets the room, the `GameSim`, the server or another client's state: the client and brain import only the protocol, the
  snapshot decoder and public constants (`multiplayer/tests/bots.test.ts` reads their imports and fails on a `server/`, `Room` or
  `GameSim` reference). It sees what a snapshot contains, which is what a player's screen is drawn from.
- Every frame goes through `Session.receive`: parsed by `parseClientMessage`, token-bucket rate limited, counted for strikes. A bot
  that misbehaves is closed like any client.
- Its connection is **narrowed by the server** (`Session.botRoom`): it may `hello`, `join` the room it was made for, `in`, `ack`,
  `ping`, `leave`. Create, list, join another room, add bots, start, change mode: each is refused as a protocol violation
  (a test fires all of them at a live bot).
- Its ship is driven by the same queue as anyone's: `Room.receiveInput` → one command per tick → `GameSim.stepAll`. Lives, cooldowns,
  boost, the laser, power-ups, revives, lag handling (`catchup`) and the away protection all apply. A bot with no lives sends nothing
  and cannot move; one in a lobby or countdown has no ship.

## Authorization

Everything is checked in `BotManager.add` before anything is created:

| Rule | Refused with |
| --- | --- |
| The server must offer bots (`MP_BOTS=1`) | `bots_disabled` |
| Only the **host** of the room may add or remove (`not_host` for anyone else) | `not_host` |
| Only a **private** room: a listed room is public matchmaking, and bots never appear in it | `bots_refused` |
| Only **co-op** (versus is experimental and off by default; a room with bots cannot be switched to versus) | `bots_refused` |
| A free seat (bots still joining count) | `room_full` |
| At most `MP_BOTS_PER_ROOM` per room and `MP_BOTS_MAX` on the server | `bots_refused` |
| Host actions on bots are at least 1/3 s apart per room (no add/remove churn) | `rate_limited` |
| A network profile only on a server started with `MP_BOT_NET=1` | `bots_refused` |
| A free connection slot (`MP_MAX_SESSIONS`; each bot is a session) | `server_full` |

A bot cannot create a room (its connection may not), so it cannot appear in any list. Names are chosen by the server; the **BOT**
mark comes from the server's flag on the member (`MemberInfo.bot`), not from the name, so a person who names themselves "BOT x" is
still shown as a person in the lobby tags (the in-game label does show their chosen name as typed).

## Lifecycle and cleanup

| Event | What happens |
| --- | --- |
| Host presses ADD BOT | the bot connects, says hello, joins by code, is seated (mid-round, in co-op, it flies at once) |
| Host presses REMOVE | seat and ship leave the round; the connection is closed; the session is freed |
| The last person leaves, or their seat's grace (15 s) runs out | the room closes; every bot in it is disconnected and forgotten; **bots never keep a room alive** |
| A room fails (a bug in its tick) | closed like any room; bots go with it |
| A bot's connection is closed by the server (idle, rate limit, congestion, a developer's `close`) | the bot reconnects as a browser does: a new connection, `hello` with its token, the same seat and ship. Retries after 0.25 s, 0.5 s, 1 s, then every 1 s, for at most 30 s; given up sooner if the room has let the seat go; then it is removed |
| A person drops and returns | the bots are exactly as they left them (their ships were protected while the person was away, as for any dropped seat) |
| A round with bots in which nobody is flying | a person who is alive but has touched no control for **90 s** gets the round stopped (result: "Nobody was flying"); the room waits in the lobby. A person who is *out of lives*, watching their bots, is not "away". Any round with bots stops at 30 minutes. Rooms of people only are unchanged |
| Rounds in a row | a round only follows a round in which a **person** touched a control: bots pressing keys do not count |

Each bot is one `Session` in `server.sessions` (so it counts against `MP_MAX_SESSIONS`), one seat, one entry in the manager's set,
and nothing else: no timers of its own, no socket. A test adds and removes a bot twenty times and checks that sessions, bots and
members are back where they started.

## How the bot plays

"Reasonably competent, inexpensive": no search or planning beyond about a second.

1. **Stay alive.** For every asteroid, UFO and UFO shot it estimates velocity from consecutive snapshots (shots come with theirs),
   finds the closest approach within 1.4 s, and if that is nearer than the hull plus 38 px it adds an escape push away from where
   the thing will be. Walls push back. A shield or respawn protection makes it bolder. Teammates push a little, so the bots spread.
2. **Move.** It flies only along its own nose, as a person must: if the way out is forwards or backwards along the nose it goes that
   way while keeping its guns on the target; otherwise it turns to face the exit (or its opposite, to back out). When nothing
   threatens it, it keeps a comfortable range from its target (190–270 px, per bot) or drifts to the middle.
3. **Pick up what is worth having.** A Revive is worth a lot **only when a teammate is out of lives** (the same condition the game
   uses to drop one), and the bot goes for it from anywhere in the arena, boosting if it is far. Shields, mega power and the rest
   are taken when near, reachable before they expire, and not sitting beside a rock.
4. **Shoot.** It picks the most urgent target (a UFO, or a rock heading at it, then the nearest), leads it, turns with a proportional
   stick (it eases into the aim), and fires when the nose is within the target's angular size.
5. **Boost** to escape an impact less than 0.4 s away or to reach a distant Revive; **Laser** when the beam would hit three things,
   or a UFO or armoured rock; both held for a few ticks then released (they act on key presses).

Measured on the stepped server (no network; `bots: how well they play`, which is reproducible: its random bytes are fixed): three
bots with an idle person, 80 s of game time, six seeds: every round was still going, the three bots together scored **29 000 to
38 000** points, every bot was still in the round at the end (the worst finished with one life and two others at two), and the idle
person was revived by a bot in three of the six (once each; a Revive only drops, from a destroyed rock or UFO, while somebody is out).
`bots-e2e.test.ts` places a Revive beside a downed person and checks that a bot flies to it and collects it. They are decent, not
perfect: a UFO volley or a wall of rocks still kills them. `skill` (0–1) exists in the brain for a later difficulty setting; nothing
sets it yet.

## Simulated networks (development only)

`MP_BOT_NET=1` (with `MP_BOTS=1`, from the project directory) loads `lab/server/botNetwork.ts` on demand: the lab's own presets
(`lab/presets.json`: `lan`, `broadband`, `transatlantic`, `wifi`, `mobile`, `congested`, `awful`), parsed by the lab's own command
language and carried out by the lab's own `Shaper`, wrapped around that one bot's in-memory connection at the **message layer**
(delay, jitter, loss of snapshots and inputs, bandwidth, in order, per direction). The lobby then has a drop-down beside **+ ADD
BOT** and the bot's tag says `BOT · WIFI`. A server without `MP_BOT_NET` never loads it, never advertises profiles, and refuses a
profile asked for by hand.

It runs on a virtual clock that moves with the server's ticks (`TickClock`), so it is deterministic under test. A bot behind a long
link takes its seat later, sends commands the server receives late (the room's `catchup` policy applies to it as to anyone), and
its snapshots arrive late and thinned (the server's `fresh` pacing sees its acknowledgements). It is the same model as a lab
player's `net` command, and **not** the stream or packet layers (a bot has no TCP under it); for those use the lab with real browsers.

## Resources

Measured with `node scripts/mp-load.mjs --rooms N --players 4 [--ai 3] --seconds 30` against the real server over real sockets
(Windows 11, Node 26, the load generator on the same machine; `--ai 3` is one scripted player and three bots per room). The
scripted players fly and shoot at random, so rounds end and restart.

| rooms × seats | seats are | tick p50 | tick p99 (worst) | server CPU | RSS | out |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 5 × 4 | 4 people | 0.63 ms | 3.4 ms | 15.8 % | 96 MB | 1.62 Mbit/s |
| 5 × 4 | 1 person + 3 bots | 0.90 ms | 5.9 ms | 13.9 % | 105 MB | 0.43 Mbit/s |
| 10 × 4 | 4 people | 1.04 ms | 6.3 ms | 29.8 % | 115 MB | 3.40 Mbit/s |
| 10 × 4 | 1 person + 3 bots | 1.40 ms | 7.9 ms | 15.0 % | 137 MB | 0.80 Mbit/s |
| 25 × 4 | 4 people | 1.5–1.6 ms | 6.1–11.1 ms | 42–52 % | 158–161 MB | 8.1–8.3 Mbit/s |
| 25 × 4 | 1 person + 3 bots | 2.3–2.9 ms | 11.3–17.3 ms | 20–34 % | 153 MB | 1.5–2.1 Mbit/s |

(Two runs of each 25-room row; the 16.7 ms budget is one tick at 60 Hz. Nothing was dropped, no connection was lost, no room faulted.
The "tick" columns are time inside `GameServer.tick()`; a bot's input handling runs inside it, whereas a person's socket work
(frame parsing, compression) runs outside it, in the event loop, which is why the tick figures rise with bots while total CPU falls.)

- **CPU:** about **20 µs per bot per server tick** on average (`botLoad.cpuMs / botTicks`; one decision is 20–40 µs, the input
  and ack handling through `Session` the rest), i.e. about **0.12 % of a core per bot**. Seventy-five bots are about 9 % of a core. A
  bot costs more than a person's seat in tick time and less in total CPU, because it has no socket and no compression.
- **Memory:** nothing grows with time (RSS 149 → 151 MB and 147 → 152 MB over the 30 s measurements; one run's 130 → 159 MB was the
  rooms still filling). A bot's own state is a few hundred bytes plus the latest snapshot text and a velocity map of the things in
  the field.
- **Bandwidth:** none: bots have no socket, so a room of 1 + 3 sends a quarter of the bytes of a room of four.
- **Capacity:** the practical limit with bots is the tick budget, roughly 15–20 rooms of 1 + 3 per core on this machine, against
  about 25 rooms of four people. The intended use, a few private test rooms, is two orders of magnitude below it.
- **Bounded by construction:** `MP_BOTS_MAX` (12), `MP_BOTS_PER_ROOM` (3), `MP_MAX_SESSIONS`, rooms close with their people, the
  away and 30-minute round limits.

## Limitations

- **Not a human.** The bot reacts at 30 Hz to the newest snapshot with no reaction delay, aims well, and never panics or gets
  bored. It plays co-op only (it does not shoot ships; versus is off the table). Its competence is fixed: there is no difficulty
  setting yet.
- **No lag-compensation test value.** Bots in co-op exercise movement, prediction, interpolation, revives, snapshots and
  disconnect handling. Versus lag compensation needs people or the lab's duel.
- **Messages, not packets.** A bot's simulated network is the message layer only. Its connection cannot stall at the TCP level or lose
  real packets.
- **In-process.** Bots run on the server's single thread, so a pathological number of them costs tick time like any other load
  (see Resources). A separate-process bot (a real WebSocket client) is possible, since `BotClient` only needs a `send` and a
  `receive`, but nothing here needs it; real sockets would also cost per-IP connections and compression.
- **Host-only, per room, in memory.** Bots do not survive a server restart (no room does). A host who leaves while others stay hands
  the controls to the next person; bots are never hosts.
- **Names.** Bots are named `BOT <name>` by the server; a person's name is not restricted from starting with "BOT" (the lobby tag
  and the server flag are what identify a bot).
- **Spreading is weak.** Bots avoid each other only a little; ships do not collide, so two bots sometimes sit on top of each other.
- The first-release rules still hold: co-op beta, four seats, versus hidden.

## Manual testing

1. `MP_BOTS=1 MP_BOT_NET=1 npm run mp:server` (in `phaser-asteroids/`), `npm run dev`, open the game, **ONLINE**.
2. **LISTED room: no bots.** Create a listed room: no **+ ADD BOT**. Leave.
3. **PRIVATE room.** Switch to PRIVATE, create. **+ ADD BOT** three times: three purple BOT tags, `PLAYERS 4/4`, the button now says
   ROOM FULL. REMOVE one, add another with a network chosen from the drop-down (the tag shows it).
4. **START.** Four ships; bots' labels read `BOT ...`; the scoreboard and kill feed say BOT; the bots shoot and score. Stay still and
   watch: they survive on their own and revive you if you go down.
5. **Rules.** Fly into a rock: you lose a life, not the bots. Take a Revive and see "revived" in the feed. Watch the HUD: your own
   ship is predicted, the bots' are interpolated, as for people.
6. **Mid-round changes.** Esc: the menu lists the bots with REMOVE; remove one mid-round (its ship disappears), add one (it flies at
   once).
7. **Two people.** A second browser joins the room by code. Only the first is the host (sees ADD BOT / REMOVE). Fill the other two
   seats with bots. Close the host's tab: after the grace period the second person is the host and can manage the bots.
8. **Cleanup.** Leave the room, then open `http://localhost:8790/health`: `rooms: 0`, `bots: 0`, `sessions` back to the browsers.
   Kill the browser tab without leaving: the same, after 15 s.
9. **Away.** Start a round with bots and do not touch anything for 90 s with your ship alive: the round stops ("Nobody was flying")
   and the room waits in the lobby.
10. **Reconnect (dev).** With the lab (`npm run lab`), or in a node REPL against a test server, close a bot's session
    (`session.close(4999, 'x')`): its tag stays, it resumes within a second.
11. Without `MP_BOTS`: no ADD BOT anywhere; a hand-made `{"t":"addbot"}` gets `bots_disabled`.

`npm run test:online:bots` does steps 2–4, 6 and 8 in a real Chromium against a real server and saves screenshots to
`scripts/.smoke-output/online-bots-*.png`.

## Tests

```bash
npx vitest run multiplayer/tests/bots.test.ts multiplayer/tests/botBrain.test.ts multiplayer/tests/bots-e2e.test.ts lab/tests/botNetwork.test.ts
npm run test:online:bots      # one Chromium through the lobby and a round (builds first)
node scripts/mp-load.mjs --rooms 5 --ai 3 --seconds 30     # resource figures (after npm run mp:build)
```

- `multiplayer/tests/bots.test.ts` (29): every authorization row; a bot connection's narrow brief; the import check; bots flying
  under the ordinary input path; joining and leaving mid-round; rounds not kept alive by bots; how well a team plays (score, survival, revives); the away and time limits;
  last person leaving, grace expiry, resume, host hand-over, a bot resuming, a bot given up on, a failed room; no leak after 20
  add/remove cycles; the per-tick cost bound.
- `multiplayer/tests/botBrain.test.ts` (16): geometry and interception; aiming, leading, evading, boosting, wall avoidance,
  Revive and pickup choices, the laser; determinism; velocity estimation.
- `multiplayer/tests/bots-e2e.test.ts` (4): real sockets and real `NetConnection` + `OnlineGame` clients: one person and three bots
  (bots score, a Revive is collected by a bot, everything is cleaned up), two people and two bots, four people with the feature on and
  unused, a server without the feature and a public room.
- `lab/tests/botNetwork.test.ts` (5): the presets as links; profiles advertised and validated; a delayed bot seats later; a bot on a
  bad link plays on, falls behind the clean one, and is cleaned up; a dropped bot resumes.
