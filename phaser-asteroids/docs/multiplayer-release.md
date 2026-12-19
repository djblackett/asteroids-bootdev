# Four-player co-op beta: release audit

What was checked, fixed and measured to get online multiplayer ready for a first four-player **cooperative** beta, and what is
still open. Companions: [multiplayer.md](multiplayer.md) (how it works), [multiplayer-staging.md](multiplayer-staging.md) (hosting),
[multiplayer-playtest-checklist.md](multiplayer-playtest-checklist.md) (what four people should do).

Nothing here is deployed. Staging is specified and the files are in `deploy/multiplayer/`, but no server was provisioned.

## Scope and decisions

- **Co-op is the release.** Versus is experimental: its code, tests and lab coverage are untouched, but the production host does not
  offer it. `MP_VERSUS=1` turns it back on (development and the lab do so). A hand-made client that asks for a versus room, or
  switches a room to versus, gets `mode_disabled`. The lobby shows mode buttons only when the server's `welcome` lists more than one
  mode.
- **Four seats per room** (`MP_MAX_PLAYERS`, default 4, 1 to 8). The fifth player is told the room is full.
- **Online co-op uses independent lives plus Revive pickups, not a shared lives pool** (local co-op's `SHARED_LIVES_ENABLED`). Each ship
  has three lives; a teammate's Revive brings an out ship back; the round ends when every ship is out. Making the pool shared would be
  a design change, not a release fix; it is listed under [Outstanding](#outstanding).
- There is **no wave system online**. Difficulty steps every 30 s of the round (+15% asteroid speed per step) and starts over each
  round. It does not scale with the number of players.
- The **score is the team's**: the results show the team total and each player's own. Co-op awards no "wins".

## Audit of the co-op lifecycle

Every row has a test in `multiplayer/tests/coop.test.ts` or `release.test.ts` unless it says otherwise.

| Area | Finding | State |
| --- | --- | --- |
| Lives | Independent per ship; one ship's loss touches nobody else's | verified |
| Enemy combat, asteroid collisions | Same simulation as local play, run by the server; teammates' shots pass through ships; scores are the shooter's own | verified |
| Pickups | A pickup lying under two ships goes to exactly one; a Revive restores lives with the score kept | verified |
| Round end | Ends when the last ship is out, or the last living one leaves; reason and standings recorded | verified |
| Difficulty | Clock-driven, ignores joins and leaves, resets next round | verified |
| Joining | Mid-round joiners fly at once with full lives; a fifth player is refused | verified |
| Resuming across a round start | A player who dropped while a new round began came back **without a ship** | **fixed** (`reconnect` gives one) |
| Dropped player in co-op | A dropped ship sat vulnerable for the 15 s grace and lost lives (a live tour showed 3 to 1 in 8 s) | **fixed**: protected and flickering while away, and 2 s after returning; expires with the seat. Versus unchanged |
| Host migration | The earliest-joined connected member hosts; hands over on drop, returns on resume, new host can start | verified |
| Leaving | A last leaver ends the round at once; the room closes with its last member | verified |
| Match completion | Results, 3 s countdown, next round | verified |
| Rooms nobody plays | Forgotten tabs answer pings, so an unattended room looped rounds for ever | **fixed**: a round in which nobody touched a control ends in the lobby |
| Wins | `wins++` was counted in co-op too | **fixed**: versus only |
| Dropped round-end | A round that ends when a dropped player's seat expires carries on to the next round | verified (test added after one unexplained browser run, below) |

## Prediction, interpolation, congestion and boost in co-op

No change was needed to any of them. Evidence:

- The **simulation lab is byte-identical** before and after this work (`npm run lab:sim`, 385 runs): the room and host changes are
  outside the engines it measures.
- **Browser suite** (`scripts/online.mjs`, four real Chromium pages, 23 checks): prediction answers input before the server does,
  remote ships stay smooth, resume after a reload, a lost seat returns to the menu.
- **Live co-op tours** over a real packet-loss and delay model (`lab/scenarios/coop-beta.json`; table below). Prediction error p95
  was 0 px for every player in the undisturbed steps and at most 15 px under heavy loss; asteroid error p95 0.1 to 0.8 px; remote
  ships 4 to 19 px p95.
- Boost and bounded lag compensation were audited in the previous commit and are **versus-only**, so they play no part in co-op.

### The live four-player tour

Four homes (fibre, cable, Wi-Fi, a phone on 4G), seven steps, real sockets through a netem impairment in WSL, the production
configuration (`bounded` prediction, `catchup` input, `hybrid` interpolation, `fresh` outbound). Second run, after the fixes below;
no step was disturbed on the host (no stalls), so every number is the network's, not the machine's.

| Step | What happened |
| --- | --- |
| 1. Four homes | P1/P2 clean. P3 (1% bursty loss) 1% starved; P4 (4G) 3.7% starved, 168 ms longest. No snaps. |
| 2. Evening peak | P1/P2 unaffected. P3 5% starved (717 ms). P4 (3% loss, 2 Mbit/s up) 16.5% starved, 1.25 s longest. No snaps. |
| 3. P3 offline 8 s | Reconnected to the **same ship, score 24424, lives 2 before and after**. The others did not notice. |
| 4. Host offline 25 s | Seat removed at +15 s; the host role moved on; the old host rejoined as a new member. The other three were undisturbed. |
| 5. P4 loses every packet for 5 s | The connection stayed open, then the client reconnected and resumed its seat (ship 4, score 22377). |
| 6. All four offline 4 s | All four reconnected with their seats. Longest freeze 4.1 to 8 s (the client waits for TCP's retransmission timer). |
| 7. Recovery | P1/P2/P4 back to normal; P3 needed one more reconnect and one 121 px correction. |

The first run was the one that showed the dropped-ship life loss and a stall that did nothing in this mode (`stall` is a no-op in the
packet lab's direct mode; the scenario uses `blackout`). The scenario's "Combat" table measures ship-versus-ship hits and is not
meaningful in co-op.

**Transport limit, not a bug:** under bursty loss of 2 to 3% the connection (TCP) stalls for a retransmission timeout, 1 to 2 s, and
sometimes a full reconnect. That is what `evening peak` shows on P3 and P4. Alternative transports are out of scope for the beta; the
playtest checklist asks players on bad connections to say so.

## Visual combat discrepancy (co-op)

Not measured end to end; **derived** from measured quantities. Other entities (asteroids, teammates) are drawn about 105 to 117 ms
behind the server's present, plus half the round trip, so an asteroid moving 40 to 100 px/s (times 1 + 0.15 per difficulty step)
is shown roughly 10 px behind early in a round and 25 to 35 px behind late in one, against asteroid radii of 20, 40 and 60 px and a
5 px shot. Effect: a shot at a small or fast rock needs a slight lead, and some grazes hit or miss that the picture contradicts.
It affects every player equally and nobody is shot unfairly, so it is not a blocker. Deferred: rewinding asteroids for shots (as versus
does for ships) or drawing nearer to server time; a measurement is a follow-up.

## Server security and resource review

**Fixed**

- Per-IP limit was blind behind a reverse proxy (everybody shared the proxy's address): `MP_TRUST_PROXY=<hops>` reads the client from
  `X-Forwarded-For`, counting from the right, validated, falling back to the socket.
- An exception in a room's tick or in a message handler could stop every room: a room fault now closes that room only (members get
  `server_error` then `left: closed`; `/health` counts `roomFaults`); a message fault closes that one connection (1011); anything
  else exits for the supervisor to restart.
- Versus reachable by a hand-made client, and the fixed capacity of 8 (both now configuration).
- The `?mp=` page override could send players to another server in a release build: now honoured only in dev or unbuilt pages.
- HTTP slowloris: header, request and keep-alive timeouts (15 s, 30 s, 5 s).
- Room codes could be guessed at the speed of the message rate limit: a wrong code is now a protocol strike (they fade at one a
  second), so a connection is closed after about thirty guesses.

**Verified, unchanged:** origin allowlist (a missing Origin is also refused once a list is set), 4 KiB message limit, per-connection
rate limits and strikes, resume tokens, 5 s handshake and 20 s idle timeouts, session (1000) and room (200) caps, the welcome message
sent uncompressed, the ack-paced outbound policy that closes a connection 4005 when more than 1 MiB is waiting. Room cleanup: a room
closes with its last member; an unattended room goes to the lobby after one round; an empty lobby closes.

**Logging:** rooms log joins, leaves, drops, resumes, round start and end, host changes and "nobody played"; names are sanitised, and
no tokens or addresses are written. A stats line is logged every `MP_STATS_SECONDS`.

## Stress test

Two measurements, both on one Windows development machine with the load generator on the same machine; real hosting will differ.
Full tables and the compression comparison are in [multiplayer-staging.md](multiplayer-staging.md#estimated-resources-measured).

| Rooms (players) | Tick p50 / p99 | CPU (one core) | RSS | Down per player |
| --- | --- | --- | --- | --- |
| 1 (4) | 0.19 / 2.2 ms | 4.8% | 82 MB | 11.7 KiB/s |
| 10 (40) | 0.9 / 7.8 ms | 19.4% | 114 MB | 9.9 KiB/s |
| 25 (100) | 1.78 / 13 ms | 54.9% | 158 MB | 10.4 KiB/s |

The tick budget is 16.7 ms, so one core carries roughly fifteen to twenty rooms. A beta needs a tenth of a small VM. Compression
costs about ten points of a core at forty players, cuts traffic about 5x and does not delay the tick (zlib runs on the thread pool):
**keep it on.**

## Validation (this commit)

- `tsc` clean for the game, `multiplayer/` and `lab/`.
- `vitest run --no-file-parallelism`: **104 files, 2030 tests pass**, including 19 co-op tests, 23 release tests and the lab's own.
- `npm run build` and `npm run mp:build` succeed; `dist-mp/server.js` (265 KB) runs from an empty directory with no `node_modules`,
  refuses a bad origin (403) and accepts a good one (101).
- `lab:sim`: report byte-identical to before.
- Browser suite, four real browsers:
  - The committed HEAD passed 4 of 4 (20 checks). This branch with the original fifth-browser check failed about half of its runs;
    **cause found**: the extra Chromium window disturbed the four being measured, and the same suite without it passed 5 of 5. The
    fifth-player check is now a bare WebSocket.
  - After the fifth-player change: 4 of 5 runs passed. The failure was the pause-menu step pressing Escape between rounds (it acts
    on the lobby panel then); the step now waits for a round in progress. After that: **13 of 14 runs passed 23 of 23** (5 of 6, then
    8 of 8). The one failure was at that same wait, with the room reported in `results` when the 30 s ran out, and **was not
    explained**: a test shows the server carrying on to the next round after the same sequence (a round ended by a dropped player's
    seat expiring), and the step now prints the room's state if it recurs. Treat it as an open item, harness or page timing until shown
    otherwise.

## Not validated

- The deployment files (`Dockerfile`, `docker-compose.yml`, `Caddyfile`, the systemd unit, `mp.env.example`): written from the
  documented behaviour of each tool but **never run**: no Docker daemon, Caddy or systemd on the build machine. The bundle they run
  is tested.
- Anything over the real internet: the packet lab imitates it. The playtest checklist is how to learn the rest.
- Android and mobile browsers online.

## Outstanding

Decisions and follow-ups, roughly by importance for the beta:

1. **Privacy policy** (`public/privacy/index.html`) does not mention online play: player names are shown to other players and
   IP addresses are processed (and appear in the host's connection logs). It should say so before anyone outside the test group
   plays. Not changed here: it is the owner's text.
2. **Hosting is undecided.** A small VPS is recommended in the staging document; nothing was provisioned.
3. `MP_ALLOWED_ORIGINS` must be set in staging (the server warns when it is empty). The origin check keeps other sites' pages out;
   it is not authentication.
4. No per-IP connection-*rate* limit, only a count (16; large shared networks can hit it). `/health` is public (counts and timings
   only). A restart drops every room: there is no drain mode.
5. One process, one core. Fine for dozens of rooms; scaling out needs a room-aware router.
6. TCP stalls under bursty loss (above). A different transport is the only fix and is out of scope.
7. Co-op uses independent lives; whether to share a pool, and whether difficulty should scale with player count, are design questions
   for the playtest. A removed player's score leaves the team total.
8. The asteroid-lag estimate above should be measured if players report it.
9. Versus remains experimental (lag-compensated at 250 ms) and hidden.
