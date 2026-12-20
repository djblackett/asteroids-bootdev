# Online multiplayer

Real-time online play for up to 8 ships in a room (the beta runs rooms of 4), run by a server that owns the game. Browsers send only what their player is
pressing. Everything else (movement, shots, asteroids, UFOs, pickups, collisions, damage, deaths, scores and round results) is
decided by the server's `GameSim` and sent back as snapshots.

**Status:** works locally and on a LAN. Nothing is deployed. **The first release is a four-player co-op beta**: versus is
experimental and off by default in the production host (`MP_VERSUS=1` turns it on; it stays in the code, the tests and the lab).
Release builds hide the ONLINE button unless they are built with `VITE_MP_URL` (see [Hosting](#hosting)). What was audited for the
beta, what was fixed and what is open: [multiplayer-release.md](multiplayer-release.md); how to host it:
[multiplayer-staging.md](multiplayer-staging.md); what to test with four people:
[multiplayer-playtest-checklist.md](multiplayer-playtest-checklist.md). To playtest without three other people, the host of a private
co-op room can add **AI teammates**: [multiplayer-bots.md](multiplayer-bots.md).

## Running it

```bash
npm run mp:server     # builds dist-mp/server.js and serves ws://localhost:8790/mp (GET /health for stats)
npm run dev           # dev builds always show ONLINE on the title screen
```

Open the game in several tabs or browsers. **ONLINE** → enter a name → **CREATE ROOM** (with `MP_VERSUS=1` the lobby also offers
VERSUS). Others join with the 4-letter code or the invite link (`?room=CODE`). The host presses **START**. `npm run mp:server`
as shipped is the production configuration (four seats, co-op only); for the old eight-seat, versus-enabled development server,
`MP_VERSUS=1 MP_MAX_PLAYERS=8 npm run mp:server`.

| Setting | Where | Default |
| --- | --- | --- |
| Server URL the client uses | `?mp=ws://host:port/mp`, else `VITE_MP_URL` at build time | `ws(s)://<page host>:8790/mp` |
| Show ONLINE in a production build | `VITE_MP_URL` set, or `?online` / `?room=` / `?mp=` in the URL | hidden |
| Port / bind address | `MP_PORT`, `MP_HOST` | 8790, all interfaces |
| Allowed page origins | `MP_ALLOWED_ORIGINS` (comma-separated) | any origin (the server warns; set it in staging) |
| Connections per IP | `MP_MAX_PER_IP` | 16 |
| Reverse proxies in front (client addresses from `X-Forwarded-For`) | `MP_TRUST_PROXY` | 0 |
| Seats per room (1 to 8) | `MP_MAX_PLAYERS` | 4 |
| Offer versus rooms (experimental) | `MP_VERSUS=1` | off |
| Whole-server caps | `MP_MAX_ROOMS`, `MP_MAX_SESSIONS` | 200, 1000 |
| Stats line in the log, seconds (0 = off) | `MP_STATS_SECONDS` | 60 |
| Version reported by `/health` | `MP_VERSION` | `dev` |
| Also serve the built game | `MP_STATIC=dist` (one port for page and socket) | off |
| Seat kept for a dropped player | `MP_GRACE_SECONDS` | 15 |
| Results screen | `MP_RESULTS_SECONDS` | 8 |
| Logging | `MP_LOG=0` silences it | on |
| Snapshot sending ([multiplayer-congestion.md](multiplayer-congestion.md)) | `MP_OUTBOUND=legacy` writes every snapshot at once, as before | `fresh` |
| WebSocket compression | `MP_DEFLATE=0` turns it off | on |
| Versus lag compensation ([multiplayer-combat.md](multiplayer-combat.md)) | `MP_LAG_COMP=none`, or `rewind:<ms>`, `laser:<ms>`, `fade:<ms>:<ms>` | `rewind:250` |
| AI teammates ([multiplayer-bots.md](multiplayer-bots.md)) | `MP_BOTS=1` (hosts of private co-op rooms may add bots), `MP_BOTS_PER_ROOM`, `MP_BOTS_MAX`; `MP_BOT_NET=1` adds simulated networks (development only) | off, 3, 12 |

For a LAN game: `npm run build`, then `MP_STATIC=dist npm run mp:server`, and open `http://<this machine's IP>:8790/` on each device.

## How it fits the existing game

The audit found the game already well split for this:

- `src/core/` (`GameSim` and friends) is Phaser-free, deterministic for a given RNG, and steps at a fixed 60 Hz through the replay
  system's `FixedStepRunner`. The frozen ranked rules engines and their fixtures guard its behaviour.
- `GameScene` only reads input, steps the sim and draws it with `drawWorld` (`src/render/worldRenderer.ts`).
- Input is already an intent (`PlayerInput`: rotate, thrust, fire, laser, boost, steer), built by `readPlayerInputs` from keyboard,
  gamepad and touch.

So online play runs the same simulation, without a second copy:

| Piece | Reused | Added |
| --- | --- | --- |
| Simulation | `GameSim` with all its rules | `roster: 'dynamic'` (`addPlayer` / `removePlayer`), `stepAll` for any number of ships, `spawnPoint` hook, `shipKillPoints`, `revives`, `finish()` |
| Timing | `FixedStepRunner`, `FIXED_DT`, `seededRng` | server tick pump in `multiplayer/server.ts` |
| Input | `readPlayerInputs`, `keySchemesFor`, touch and gamepads | compact input tuples (`encodeInput` / `decodeInput`) |
| Drawing | `drawWorld`, particles, starfield, HUD widgets | `WorldView` interface so a snapshot can be drawn; 8-colour `ONLINE_PALETTE` |
| Names | `sanitizeNickname`, remembered nickname | |

Local single-player and two-player games take the old code paths: the new options are all opt-in, and the frozen rules fixtures and
the existing browser suites still pass.

## Architecture

```text
browser (OnlineScene)                                server (multiplayer/server.ts → GameServer → Room → GameSim)
  keys / pad / touch → PlayerInput                     60 Hz tick
  predict own ship (updatePlayer) ── in {seq, cmds} ──▶  queue per player → one command per tick → GameSim.stepAll
  interpolate everyone else ≥100 ms behind ◀── snap ──  every 2nd tick (30 Hz): world + events + your ack and ship
  draw with drawWorld                                   rooms, members, modes, rounds, results, resume, host migration
```

- `src/net/protocol.ts`: message types and the strict parser every client message goes through.
- `src/net/snapshotCodec.ts`: stable entity ids and compact tuple encoding of the world.
- `src/net/server/room.ts`: a room's members, input queues, round lifecycle, scoring and spawn choice.
- `src/net/server/gameServer.ts`: sessions, handshake and resume, rate limits, rooms, transport-independent (tests drive it directly).
- `multiplayer/server.ts`: Node host: HTTP + `ws`, origin and per-IP checks, `/health`, optional static files, tick pump.
- `src/net/client/`: `NetConnection` (socket, ping, auto-resume), `OnlineGame` (prediction, reconciliation, interpolation,
  events), `ServerClock` / `SnapshotBuffer`, `serverUrl`.
- `src/scenes/OnlineScene.ts` and `src/ui/onlineLobby.ts` (+ `online.css`): the scene and the DOM lobby.

### Rooms and rounds

`lobby → countdown (3 s) → playing → results (8 s) → countdown …`. Each round is a fresh `GameSim` with a new seed.

- **Co-op**: no friendly fire, Revive pickups drop as in local co-op (each ship has its own lives; a downed player is brought back by
  a teammate's pickup; there is no shared pool online). A player who joins mid-round flies straight away, and so does one whose
  connection dropped across a round start and who then resumes. The round ends when every ship is out. The results show the team's
  score, then each player's own; co-op awards no "wins". A player whose connection drops keeps their ship, protected and flickering,
  for the seat's grace period (15 s) and for 2 s after they return, so a dropped connection never costs the team lives. Rounds
  follow each other only while somebody is playing: a round in which nobody touched a control (forgotten tabs still answer pings)
  ends in the lobby, where the host starts the next one.
- **Versus**: friendly fire on, 250 points per life you take, 500 to the last ship standing, which ends the round. Mid-round joiners
  spectate until the next round.
- Ships spawn at the free point (of 8 round the arena) farthest from asteroids, UFOs, UFO shots and other ships.
- The room closes when its last member leaves. The host is always the earliest-joined member who is still connected, so if the host
  leaves or drops, the role passes on (and comes back if they resume).
- A room holds `MP_MAX_PLAYERS` seats (4 in the beta); a fifth player is told it is full. Wrong room codes count as protocol strikes
  (they fade at one a second), so guessing codes to find a private room gets a connection closed after about thirty tries.

### Netcode

- **Inputs**: the client sends a command for every 60 Hz tick in batches of 2, numbered. The server applies one per tick per player.
  What it does with late commands is the room's **input policy** (`catchup` by default; `trim` was the only behaviour before):
  - `catchup`: when a player's commands have not arrived, their ship **waits** (no input) and the player is owed that tick, up to
    24. When the late commands arrive, the ship takes two in a tick until the debt is repaid, as long as more than 2 are queued, so
    it ends exactly where the commands lead and never moves further than they say. A queue longer than 6 + the debt is a stall's
    backlog: it is trimmed to the newest 2 and the debt is forgotten. Only ticks a ship could have used are owed (none while it is
    out of the round). Movement and key presses follow the commands; everything timed (cooldowns, boost, power-ups, respawn
    protection) follows the world clock, so arriving late gains no time on any of them
    ([fairness and timing](multiplayer-prediction.md#fairness-and-timing)).
  - `trim`: the ship repeats the last command for 15 ticks, then stops; a queue longer than 6 is trimmed to the newest 2.

  Either way, a press (fire, laser, boost) among the trimmed commands is still played once if the server had not yet let go of the
  controls and the press is at most 15 ticks behind the newest command: that is a late packet. Anything older is dropped, so a
  stall's backlog is never acted out.
- **Snapshots**: 30 per second, with the last input seq the server applied or discarded (`ack`), that player's ship id, and `idle`:
  how many ticks in a row the server has had no command from them. Each connection gets the newest state its link can carry
  (the `fresh` outbound policy, [multiplayer-congestion.md](multiplayer-congestion.md)): at most one snapshot waits to be
  written, a newer one replaces it (its events ride along), and the client's acknowledgements pace the rate between 30 and 5 a
  second, so a slow link gets fewer, current snapshots instead of a growing backlog of old ones. Frames are compressed with
  permessage-deflate (a snapshot of about 1.7 KB goes as about 320 bytes).
- **Prediction**: your own ship runs locally through the same `updatePlayer` the server uses. On each snapshot the client starts
  from the server's ship and replays the unacknowledged inputs. It stops predicting from the controls when that cannot be right:
  when `idle` shows its commands are not reaching the server (it then draws what the server is doing and keeps sending), or when no
  snapshot has come for 300 to 600 ms (it holds the controls and sends nothing). A ring and a line of text on screen say so.
  Errors up to 120 px are blended out at no more than 480 px/s; larger ones are shown at once. Your own new shots are drawn ahead by
  the ticks the server has still to apply. Details and measurements: [multiplayer-prediction.md](multiplayer-prediction.md).
- **Interpolation**: everything else is drawn at least 6 ticks (100 ms) behind the estimated server time, between the two
  snapshots around it. The delay lengthens, up to 250 ms, when snapshots arrive late or unevenly. When the next snapshot is late
  anyway, each kind is carried on along its path for as long as its motion is predictable (ships 100 ms, UFOs 500 ms, the rest
  1 s) and then held, and the correction is faded out when snapshots return. Sounds, haptics and kill-feed lines from server
  events are released at that same delayed time, so they match what you see. Details, the original fixed-delay strategy (kept as
  `?interpolation=fixed`) and measurements: [multiplayer-interpolation.md](multiplayer-interpolation.md).
- **Versus combat**: each input batch says which tick the player's screen was showing. Shots and beams are tested against other
  ships where they were at that tick, up to 250 ms back (never across a respawn; asteroids, UFOs and pickups always where they
  are now), so a shot that hits a ship on the shooter's screen hits on the server. Without it, nine in ten seen hits missed even
  on a LAN. Details, measurements and the cost to the target: [multiplayer-combat.md](multiplayer-combat.md).
- **Stalls**: a link that goes silent without closing delivers everything it held when it returns. See the rate limit under
  [Security](#security).
- **Drops**: a dropped player's seat and ship stay for the grace period (shown as AWAY). The client reconnects by itself with its
  resume token and keeps the same ship. Reloading the tab resumes the same way (the token is in `sessionStorage`).

### Recovery

| What the client sees | What it does |
| --- | --- |
| nothing at all for 8 s on an open connection (snapshots or pongs should never stop) | gives the socket up and resumes on a new one |
| an attempt to resume not welcomed within 6 s (10 s for the first connection) | abandons it and tries again |
| a close it did not ask for (network, idle 4001, shutdown 1001) | retries after 0.25, 0.5, 1, then every 2 s, for 30 s |
| rate limited (4003) | the same, but gives up at the fourth such close within a minute |
| congested (4005: over 1 MiB of its messages waiting, the client is not reading) | the same as any close it did not ask for: it resumes on a new connection |
| closed by policy (1008, 1009) or replaced by another connection (4002) | gives up |
| welcomed, but not resumed (the seat expired, or the server restarted) | leaves the room, says the seat was lost, lists rooms |

Silence is only counted while the page is running: after a frozen or throttled tab the 8 s start again. Every hello carries a
client instance id and an attempt number, so a late attempt cannot take the seat back from a newer one. Connecting again by hand
after giving up offers the stored token, so it cannot make a second player while the first seat is still held.

## Protocol (version 1)

JSON over WebSocket, one message per frame, at most 4096 bytes. Client → server:

| `t` | Fields | Notes |
| --- | --- | --- |
| `hello` | `v`, `name`, `token?`, `k?`, `n?` | must be first, within 5 s; `token` resumes a seat; `k` (16 hex) and `n` order one client's attempts |
| `list` | | public rooms |
| `create` | `mode` (`coop` / `versus`), `public` | a mode the server does not offer is refused (`mode_disabled`) |
| `join` | `code` | 4 letters, no I or O |
| `leave`, `start`, `mode` | | `start` / `mode`: host only |
| `addbot`, `rmbot` | `profile?` (a lab preset name, development servers only), `id` | host only, private co-op rooms on a server with `MP_BOTS=1`; [multiplayer-bots.md](multiplayer-bots.md) |
| `in` | `s` (seq of first command), `c` (up to 8 input tuples), `a?`, `v?` | `a`: the newest snapshot tick the client has (when the welcome said `acks`); `v`: the render tick its screen showed when it sampled the first command (to 0.1 tick), for lag compensation |
| `ack` | `a` | the same acknowledgement on its own, about every 30 ms, while the client sends no inputs (watching, between rounds) |
| `ping` | `c` (client clock) | |

Server → client: `welcome` (id, resume token, tick rate, `acks?`: acknowledge snapshots, `modes?`: the room modes on offer, co-op
only in the beta, which is what the lobby shows), `rooms`, `room` (room info, including `inputPolicy`, and your id), `left`
(reason), `error` (code, message), `pong`, `snap` (`ack`, `idle` and the world). `idle` and `inputPolicy` are optional, so an older
client simply ignores them, and a client given no `inputPolicy` assumes `trim`. A server that offers bots adds `bots: {max, profiles?}`
to the welcome, and marks a bot's `MemberInfo` (and its entry in the round's standings) with `bot: true`. Snapshot acknowledgements are optional both
ways: a client sends them only when the welcome carries `acks: true`, and a server without them (or an older client) falls back
to the plain snapshot rate, limited only by the socket.

## Security

The client can only say what its player is pressing; it cannot set positions, scores, lives, hits or anything else.

- Every message goes through `parseClientMessage`: unknown types, extra-large or malformed messages, non-finite numbers, unknown
  button bits and out-of-range values are rejected or clamped. Input seqs may only move forward, by at most 600.
- Per-session token-bucket rate limit (burst 90, 60/s). Each bad or over-limit message is a strike; 30 strikes closes the socket:
  4003 when the last one was the rate limit, 1008 otherwise. Too-large frames close with 1009.
- **Backlog allowance.** A connection that was silent for T seconds may deliver at once what the limit would have let through
  over T (at most 720 messages beyond the burst), for up to 5 s. It covers only `in` and `ping` frames of at most 512 bytes. A
  client that goes quiet on purpose to use it gets a bigger burst but no higher long-run rate than one that never pauses. The
  silence is measured on a real clock, so a server that froze does not punish its players for it.
- The allowance covers total silence, which is what a TCP stall looks like. A link that trickles for seconds and then floods
  earns none; that client is rate limited and resumes.
- Handshake timeout 5 s, idle timeout 20 s; caps on sessions (1000), rooms (200), players per room (`MP_MAX_PLAYERS`), connections per
  IP (16: behind a reverse proxy this needs `MP_TRUST_PROXY`, or every player shares the proxy's address). HTTP header and request
  timeouts of 15 s and 30 s.
- A fault inside one room's tick closes that room and nothing else; an exception while handling one connection's message closes
  that connection (1011); anything else exits the process for the supervisor to restart (docs/multiplayer-staging.md).
- A build made with `VITE_MP_URL` ignores `?mp=` in the page's URL, so a link cannot send players to another server.
- Origin allowlist (`MP_ALLOWED_ORIGINS`), `maxPayload` 4096. Server-to-client frames are compressed (permessage-deflate, a
  13-bit window, about 100 KiB of zlib state per connection; `MP_DEFLATE=0` turns it off). The welcome, which carries the resume
  token, is always sent uncompressed, so the secret never enters the shared compression context.
- A snapshot acknowledgement can only acknowledge a tick that connection was sent; anything else is ignored. It paces that
  connection's own snapshots and nothing else.
- Names go through the leaderboard's `sanitizeNickname`; the lobby writes all text with `textContent`.
- Resume tokens are random 128-bit values, sent only to their owner, and only resume a seat that still exists.

## Tests

```bash
npm run test:multiplayer   # Vitest: multiplayer/tests (also part of `npm test`)
npm run test:online        # build + 4 real browsers (Playwright) against a real server
```

`multiplayer/tests/`:

- `consistency`: every client gets the same world; ids are stable; acks and `me` are right.
- `combat`: shots destroy asteroids and pay the shooter; versus kills and the last-standing bonus; no friendly fire in co-op.
- `lifecycle`: join, leave and rejoin; countdown, rounds, results, next round; respawns; mid-round joiners.
- `disconnect`: grace period, resume, expiry, host migration, room close.
- `stall`: backlogs after 2 to 19 s of silence, the abuse limits around them, obsolete inputs, late attempts.
- `prediction`: both input policies with late commands (catching up exactly, never faster than sent, trimming a backlog), the
  client's prediction through upload, download and two-way stalls, and correction smoothing that changes only what is drawn.
- `recovery`: the client against a hand-driven socket and clock: silence, timeouts, giving up, a lost seat.
- `validation`: malformed and hostile messages, rate limits, caps.
- `roster`: the core's dynamic roster, the codec and the timeline.
- `e2e`: four `NetConnection` + `OnlineGame` clients against the real Node host, including drop and resume.
- `outbound`: the `fresh` send policy against `legacy` on a simulated bottleneck the server cannot see: bandwidth caps, a
  collapse, recovery, a longer path, an outage, a jittery clean link; and its lanes (supersede, carried events, reliable order).
- `congestion`: one connection that stops taking data costs the other members and the room nothing, holds one snapshot, and is
  closed with 4005 past 1 MiB; acknowledgements parse, pace, cost no strikes and cannot be forged into anyone else's.
- `outbound-host`: real sockets: snapshots compressed and the welcome never; the real client acknowledging while flying and
  while watching.
- `coop`: the four-player beta's lifecycle: lives, revives, round end, joining, leaving and resuming across round starts, host
  hand-over, the team score, rounds that stop when nobody plays, a dropped player's protected ship.
- `bots`, `botBrain`, `bots-e2e` (and `lab/tests/botNetwork`): AI teammates: who may add them, the connection they are given,
  lifecycle and cleanup, how they play, real-socket rooms of one person with three bots and two with two
  ([multiplayer-bots.md](multiplayer-bots.md#tests)).
- `release`: the versus flag, room capacity, one failing room, addresses behind a proxy, the environment, `/health` and the real
  host's limits, the client's server choice, room-code guessing.

`scripts/online.mjs` drives four Chromium pages through the real UI: create, join by invite link, start, fly and shoot, then checks
that all four draw the same world. It also checks that prediction answers in under 3 frames, and covers reload-resume, tab close,
the host leaving, and that single-player still starts. Screenshots go to `scripts/.smoke-output/online-*.png`.

Two things about that suite are about the machine, not the game, and are reported as such:

- **Reload-resume runs against the shipped seat grace (15 s, read from `room.ts`).** The suite once shortened it to 8 s so a closed
  tab cleared sooner. A reload takes 3.5 to 6 s to load and 1 to 4 s more to be back in the round, varying by a factor of two on
  one machine within minutes (18 isolated reloads, with the grace at 8 s or 30 s, all resumed the seat; every suite failure was a reload
  that outlasted the grace). The check prints how long the reload took against the grace, and a failure where the tab was not back in time is
  labelled `ENVIRONMENT`: resuming was never tried. A failure with the tab back in time is a real resume fault.
- **A closed tab is a closed browser context.** `page.close()` returns at once but, in this Chromium, leaves the page's WebSocket
  open until the server's 20 s idle limit (the same on the committed code), so "the others see the player drop" would be waiting for
  that, not for the game.

To watch four autonomous clients under bad network conditions, and measure them, use the
[network laboratory](multiplayer-lab.md): `npm run lab`.

The existing co-op suite's stress check ("stays smooth", average frame under 25 ms) is borderline on slow software-WebGL hosts
with or without this work; the baseline comparison is in [test-performance.md](test-performance.md).

## Hosting

Staging is specified, not deployed: [multiplayer-staging.md](multiplayer-staging.md) has the requirements, measured resource use,
environment, secure-WebSocket setup, logging, health checks and hosting options, with files in `deploy/multiplayer/`. The game page
stays a static site (GitHub Pages today), which cannot run this long-lived Node WebSocket server. Two options:

- **A small VM or container** running `node dist-mp/server.js` (one self-contained file from `npm run mp:build`) behind TLS
  (`wss://`), with `MP_ALLOWED_ORIGINS` set to the game's origins. The least work, and the choice for the beta.
- **Cloudflare Durable Objects**, one object per room. `GameServer` and `Room` don't depend on `ws`; they talk through a small
  `Transport` interface. But the tick pump and session routing would need porting, and Durable Object pricing for a 60 Hz loop needs
  checking.

Either way, build the web game with `VITE_MP_URL=wss://…/mp` to show ONLINE in release builds. The Android build needs the same
variable.
