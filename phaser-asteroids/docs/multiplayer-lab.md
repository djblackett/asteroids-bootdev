# Multiplayer network laboratory

Four autonomous browser clients play a continuous game through the real multiplayer server while you, or a script, make the
network between them worse. You watch what that does, and the lab measures it.

Everything lives in `lab/`. It is not part of any game build, and it changes no game code: the clients run the real
`OnlineScene`, `OnlineGame` and `NetConnection`, and the server is the real `multiplayer/server.ts`. The lab watches them from
outside. For the system under test, see [multiplayer.md](multiplayer.md).

## Launch

```bash
npm run lab                          # console window + a command prompt in this terminal
npm run lab -- --tour normal         # the same, starting a tour once everyone is flying
npm run lab -- --no-browser          # serve only; open the printed URL yourself
npm run lab:tour                     # all tours, headless, a report for each, then exit
npm run lab:tour -- recovery         # one tour (add --headed to watch it)
node dist-lab/node/main.js --compare before.json after.json
```

`lab` and `lab:tour` build first. Chrome or Edge is needed; set `CHROME_PATH` if it is somewhere unusual.

| Option | Meaning | Default |
| --- | --- | --- |
| `--port` | console page and `POST /cmd` | 8899 |
| `--proxy-port` | player N's port is this plus N − 1 | 9101 |
| `--seed` | world, loss/jitter and autopilot randomness (tours use their own) | 1 |
| `--mode versus` | ships can shoot each other | co-op |
| `--mortal` | ordinary lives: ships can be eliminated | off (see below) |
| `--headless` | interactive mode with no window | |
| `--software-gl` | render without a GPU | |

Everything listens on 127.0.0.1 only.

**Lives.** A ship that is out watches until its round ends, and a spectator tests nothing. So by default the lab's server side
restores a ship to full lives when it is down to its last one: ships are still destroyed and respawn, but all four keep flying.
This is the one way the lab changes the game. `--mortal` switches it off.

## The console page

The four clients are real pages, each in its own frame and, in Chrome, its own process. **Split** shows all four; **P1–P4**
enlarges one player's screen; **Server** shows the server's own world with no interpolation or delay. The others stay running in
a strip below. Keys (with the page focused): `1`–`4`, `0` for the server, `S` for split, `O` for all overlays.

A card announces every change. The sidebar keeps the conditions now in force, live measurements, and a log.

**Overlays**, drawn on each client:

| Mark | Meaning |
| --- | --- |
| white squares | **rendered**: where this client drew it |
| red circles (dashed for asteroids), with a yellow line and distance for ships | **authoritative**: where it is on the server now |
| green circle | **predicted**: the local ship's predicted position, before the correction smoothing |
| orange, red and purple rings; dashed blue rings; text top left | **interp**: each remote thing carried on past the newest snapshot (orange), held past its bound (red), or drawn behind on its own path (purple, `lagged` only); a smoothing correction still being faded out, sized as the correction; the strategy, the delay drawn at and wanted, the snapshot time buffered or UNDERRUN, the largest correction |

A gap between rendered and authoritative is normal: remote things are drawn 100 ms or more in the past on purpose, plus the link's
delay.

## Commands

Type them at the `lab>` prompt, in the console page's command box, or send them from elsewhere:

```bash
curl -s -X POST --data "net p2 latency=200 loss=5" http://127.0.0.1:8899/cmd
```

Targets are `all`, `p1`…`p4`, or a list like `p1,p3`.

| Command | Does |
| --- | --- |
| `net <target> [up\|down] [stream\|packet] key=value…` | set `latency=<ms>`, `jitter=<ms>`, `loss=<%>`, `bw=<kbit/s or 2m>`, and at the packet layer `burst=<packets>`; `0` turns one off. Default: both directions, message layer. `packet` only in the packet lab |
| `preset <name> <target>` | a named condition from `lab/presets.json` (replaces the target's message-layer settings) |
| `stall <target> <seconds> [up\|down]` | hold everything, connection left open |
| `drop <target> <seconds>` | reset the TCP connection and refuse reconnects for that long |
| `blackout <target> <seconds>` | packet lab only: lose every packet both ways for that long; the connection stays open and TCP backs off |
| `clear [target]` | back to a clean link |
| `view split\|server\|p1…p4` | change the console view |
| `overlay predicted\|authoritative\|rendered\|interp\|all on\|off` | toggle overlays |
| `bot <target> on\|off` | off: click that client's view and fly it yourself |
| `predict <target> legacy\|bounded\|neutral\|expiry\|smoothed` | that client's prediction strategy, at once ([multiplayer-prediction.md](multiplayer-prediction.md)) |
| `inputs catchup\|trim` | the server's handling of late commands, in every room, at once |
| `interp <target> fixed\|adaptive\|extrapolate\|velocity\|smooth\|elastic\|hybrid\|lagged` | how that client draws everything but its own ship, at once ([multiplayer-interpolation.md](multiplayer-interpolation.md)) |
| `compensate none\|rewind:<ms>\|laser:<ms>\|fade:<ms>:<ms>` | the server's ship-versus-ship lag compensation, in every room, from the next shot ([multiplayer-combat.md](multiplayer-combat.md); default `rewind:250`) |
| `tour list`, `tour run <name>`, `tour stop` | scripted tours |
| `mark <text>` | note something in the log and report |
| `status`, `stats`, `report` | current state; a live table; write what has been measured |
| `help`, `quit` | |

`latency` is **one way** and applies to each direction set: `net p1 latency=100` adds about 200 ms to P1's round trip. Examples:

```text
net p2 down latency=250 jitter=80 loss=5     P2 receives badly and sends normally
net all bw=512                               everyone on a 512 kbit/s link, each direction
net p3 stream latency=80                     delay P3's TCP bytes instead of its messages
stall p1 2                                   a two-second freeze
drop p4 20                                   longer than the server's 15 s grace period: the seat is lost
```

## Three kinds of impairment

The game runs over WebSocket, which is TCP. That matters for what each setting means.

| | Where | Can do | Cannot do |
| --- | --- | --- | --- |
| **message** (application level) | a WebSocket proxy that handles whole messages | delay, jitter, bandwidth, and *lose* snapshot (`snap`) and input (`in`) messages | happen like this for real: TCP never delivers a stream with a message missing |
| **stream** (user-space TCP) | a TCP proxy that handles bytes | real delay, throttling and back-pressure, stalls, connection resets | lose packets |
| **packet** (genuine transport level) | netem on a real Linux link, in the packet lab ([multiplayer-packet-lab.md](multiplayer-packet-lab.md)) | real packet loss, bursts and everything TCP does about it: retransmission, timeouts, congestion control, head-of-line blocking | run outside WSL on Windows; it needs the helper installed once |

- Message **loss** asks "what does the game do when an update is simply absent?". That is relevant for a server that skips
  updates under load, or a future unreliable transport. It is *not* what a lossy network does to this game today, which is a
  pause followed by a burst: approximate that with `stall`, or produce it for real in the packet lab.
- Jitter never reorders: a late item holds back those behind it, as TCP does.
- Only `snap` and `in` are ever lost. Everything else in the protocol is delayed but always delivered.
- Byte counts are TCP payload (WebSocket framing included, TCP/IP headers not).

### Real packet loss

Use the packet lab: `npm run lab:packet` ([multiplayer-packet-lab.md](multiplayer-packet-lab.md)). It runs this lab in a network
namespace in WSL, applies netem per player and direction where packets arrive, and adds what the kernel saw to every report.

`lab/netem.sh` is the older, quicker tool for a plain Linux machine. It places netem on the sending side of `lo`, where Linux
hands it TCP super-packets of up to 64 KiB, so a configured loss is drawn per write rather than per packet and loses far fewer
packets than asked (measured: 0.03 % of segments at 1 %). Use it for delay and bandwidth only.

```bash
sudo lab/netem.sh apply p2 delay=60 jitter=20 loss=2
sudo lab/netem.sh show
sudo lab/netem.sh clear
```

Run it on the machine running the lab (Linux, or with the lab and browser both inside WSL), and use `mark` so the report says
when it was on. On Windows alone, a packet-level tool such as [clumsy](https://jagt.github.io/clumsy/) can filter a player's
port (`tcp.DstPort == 9102 or tcp.SrcPort == 9102`).

The clumsy filter above has not been tried.

## Tours

A tour is a JSON file in `lab/scenarios/`: a seed and a list of steps. Each step starts from a clean network, applies its `set`
commands, runs `events` at their times, and is measured separately.

| Tour | Shows | About |
| --- | --- | --- |
| `normal` | clean reference, broadband, far server, a mixed room | 2 min |
| `unstable` | jitter, loss, Wi-Fi, short stalls | 2 min |
| `degraded` | 400 ms round trip, tight bandwidth, one-sided trouble | 2.5 min |
| `recovery` | cuts of 3, 10 and 20 s; stalls of 2 and 5 s | 2.5 min |
| `stalls` | stalls of 2, 5, 10 and 20 s, one direction only, and five in a row | 4 min |
| `combat` | versus: stalls and a cut while every ship is shooting | 2 min |
| `prediction` | one player at a time: upload-only, download-only and two-way stalls of 2 and 5 to 6 s, a bad upload, uneven delay, then everyone | 3 min |
| `interpolation` | P1's download uneven, bad, hiccuping and stalled; others' upload hiccups and a stall (stop-and-hurry ships); everyone's download uneven. Read P1's columns | 2.5 min |
| `floor` | a clean network six times: what this machine measures when nothing is wrong | 2 min |
| `release-ladder-<layer>` | round trips of 40 to 220 ms, jitter of 15 and 30 ms, loss of 0.5 to 5 % and in bursts, everyone alike | 5.5 min |
| `release-profiles-<layer>` | home Wi-Fi healthy and busy, 4G good and on the move, a far server, a congested line, short dropouts | 4 min |
| `release-stress-<layer>` | independent impairments, each from a recovered link and followed by a measured 40 s recovery: 250±120 ms with 10 % loss, a half-second round trip, 10 % loss, too little bandwidth, a 5 s outage | 5.7 min |
| `release-recovery-<layer>` | one cumulative experiment, no settling: sustained 300 and 96 kbit/s, a collapse to 48, recovery, a sudden 500 ms round trip at 200 kbit/s, an 8 s outage, a link flapping between 64 kbit/s and 2 Mbit/s, recovery after each | 4.7 min |
| `packet-smoke` | packet lab only: one loss step and one blackout, to see the layer work | 1 min |
| `combat-fairness` | packet lab only: versus duels in an empty arena flown by the duellist; broadband, busy Wi-Fi, P1 far and P1 distant, each without and with lag compensation. Read the **Combat** table ([multiplayer-combat.md](multiplayer-combat.md)) | 6.5 min |
| `censor-check-<layer>` | only P1 impaired (loss, bursts, jitter, an outage): does a condition make its own browser pause? | 2.2 min |

The release tours come once per layer: `packet` (packet lab only), `message` and `stream`. A step a layer cannot make is reduced
to what it can (the stream layer loses nothing; the message layer has no bursts), and an outage is a `blackout` at the packet
layer and a `stall` elsewhere. `node lab/packet/summarize.mjs --compact <reports>` puts the layers side by side.

`predict`, `inputs` and `interp` may also be tour steps, but a tour meant for comparing strategies should leave them to the
command line, which sets them before any client joins and names the report after them:

```bash
npm run lab:tour -- prediction --prediction legacy --input-policy trim     # report: <time>-prediction-legacy-trim-hybrid
npm run lab:tour -- prediction --prediction bounded --input-policy catchup
npm run lab:tour -- interpolation --interpolation fixed                     # report: <time>-interpolation-bounded-catchup-fixed-fresh
npm run lab:tour -- release-stress-message --outbound legacy --deflate off   # the server before multiplayer-congestion.md
```

`--outbound legacy|fresh` and `--deflate on|off` set the server's snapshot sending and compression
([multiplayer-congestion.md](multiplayer-congestion.md)); the report name ends with the policy, and `-nodeflate` when compression
is off. Every report has a third table, **Congestion**, per player: snapshot age at the step's start (marked `inherited` over 1 s),
its largest and its value at the end, **fresh after** (from the start of the measured part of the step until every snapshot
stayed under 300 ms old for 2 s; `never` with the step's length as a floor), what the server sent and superseded, its snapshot
interval, queueing estimate, oldest unacknowledged snapshot and user-space buffer, and in the packet lab the kernel's send
queue, netem's backlog and the wire rate. `summarize.mjs --congestion` pools those.

In the console page each client's label shows its strategy, and the conditions panel shows the server's policy.

```json
{
  "name": "mine",
  "title": "My tour",
  "seed": 7,
  "settleSeconds": 2,
  "steps": [
    { "title": "P2 struggles", "seconds": 30, "set": ["preset broadband all", "net p2 down loss=8"], "events": [{ "at": 10, "do": "stall p2 1" }] }
  ]
}
```

`settleSeconds` at the start of each step are left out of the figures. Every file is checked before anything runs. Two more
fields make a duel: `"arena": "empty"` (the server's field holds only ships and what they fire) and `"bot": "duellist"` (the pages
fly the duellist of lab/web/duellist.ts instead of the explorer). A report gets a **Combat** table whenever anyone fired: shots,
the server's ship hits, the hits the shooter's own page drew (its projectiles drawn touching another, unprotected ship), the
server's hits as a share of those (totals), then shot by shot (matched by snapshot id): the seen hits the server did not count
and the counted hits the page never drew (0 and 0 is full agreement), lasers and laser hits, hits taken.

`--compensation <variant>` sets the server's lag compensation before anyone joins; a report of anything but the default is named
for it (`-none`, `-rewind_150`).

`lab:tour` starts a fresh server, network and browser for each tour, with the tour's seed. That makes runs **comparable, not
identical**: timing is real, so the game unfolds a little differently each time. Run a tour two or three times before trusting a
small difference.

## Reports and what the figures mean

`lab/results/<time>-<tour>/report.md` and `report.json`, one row per player per step. `--compare` puts two runs side by side.

| Figure | Definition |
| --- | --- |
| frame p95 ms, fps | time between browser frames of that client |
| snap age | at each drawn frame, the server's tick now minus the newest snapshot's tick: how stale the newest information is |
| buffer / starved % | snapshot time still ahead of the interpolation point; negative means it ran dry and things freeze |
| pred err | where this client said its ship would be after input *N*, against where the server put it after input *N* |
| corrections /min, correction max | snapshots that moved the predicted ship by more than 0.5 px, not counting a hit or a respawn, and the largest. The largest is a **measurement**: what happened in that step, not a bound. The calculated worst case is in [multiplayer-prediction.md](multiplayer-prediction.md#measured-and-estimated-worst-cases) |
| snaps, snap max | corrections drawn at once instead of blended (over 120 px with `bounded`, 60 px with `legacy`) |
| held %, longest hold | frames in flight on which the controls did not drive the ship (prediction `starved` or `blind`), and the longest such spell |
| own / remote / world / shot jumps per minute | drawn movement a ship cannot make (more than top speed × 1.25 × movement time + 8 px), or an asteroid departing from its own velocity by more than 8 px. Movement time is the frame time, except for your own ship, which advances in whole 60 Hz ticks and is judged by the ticks it ran that frame. Respawns and new objects are not counted. Shots are other players' (they fly straight) |
| others drawn p50 / max ms | how far behind the server's clock the world was drawn: the latency interpolation adds |
| underrun %, longest underrun | frames drawn past the newest snapshot, and the longest such spell |
| held past bound % | frames with something held still past its extrapolation bound |
| remote / asteroid err | each remote ship and asteroid against the server's position at the tick drawn (from the lab's own truth stream, every tick); a ship in another life is skipped |
| recovery max | after an underrun, until every remote ship is within 24 px and every asteroid within 8 px of the truth (5000 if not within 5 s) |
| rtt | the game's own ping, so it includes message-layer delay. The game smooths it over about 10 s, so a step's first seconds still carry the previous step's value |
| down / up kbit/s | bytes on that player's TCP connection |
| input queue max, server starved % | the most inputs waiting at the server; ticks on which it had none (it waits under `catchup`, repeats the last under `trim`) |

A step's event list also follows each player's seat: `connection lost` and `resumed its seat` with the ship, score and lives it
had then, `rejoined in a new seat`, `server removed the seat`, and `DUPLICATE` when one name holds two seats.

The first figures are recorded in [multiplayer-lab-baseline.md](multiplayer-lab-baseline.md) and `lab/baseline/`. What changed
when stall handling was fixed is in [multiplayer-recovery.md](multiplayer-recovery.md).

### Trusting the numbers

- **The machine must be quiet.** Five WebGL pages, a server and two proxies share it. Each step records the server's tick rate,
  the longest freeze of the lab's own process, and every pause of the browser or of anything between the lab and it: the lab's
  clock message, sent every 50 ms on a channel that is never impaired, arriving 60 ms or more late, or the page being hidden.
  The half-second samples around such a pause (the one it arrived in, the one before, the two after) are left out, and the
  report says what share was. A step is marked **DISTURBED** if more than a quarter of any page's samples were left out, a page
  drew almost nothing, the lab's process froze for 100 ms, or the server fell under 58 Hz. Do not use disturbed steps as a
  baseline. Games, backups, builds and other heavy work in WSL are enough to cause it. Reports made before 2026-12-17 used a
  250 ms clock and marked a whole step for one pause of 100 ms.
- **Headless Chrome on Windows pauses.** Every page at once, for 0.2 to 1.4 s, several times a minute, on an idle machine; a
  shown window does not. In a clean six-step `floor` run headless, four steps were disturbed for that reason. Use `--headed` for figures you mean
  to trust (the packet lab does so by default).
- Compare runs made the same way (headless or headed, same machine, same GPU).
- On Windows the lab keeps one CPU core busy so that its delays and the server's ticks are accurate to about a millisecond, as on
  a Linux server. A production server on Windows would tick in pairs about every 31 ms instead.
- The autopilot plays from what its own screen shows, so under bad conditions it flies differently, as a person would.
- Countdown and results screens are shortened to 1 s and 2 s to keep ships in the air.
- The lab's measurement channel and the server view are never impaired.

## Offline lab

`npm run lab:sim` runs the real server, rooms, `OnlineGame` and predictor with four autopilot clients, in one process, on a
simulated clock, over scripted links: latency, jitter that never reorders a TCP stream, and stalls in either direction. A 48 s run
takes about half a second and the same seed always gives the same figures, so it is the place to compare strategies over many seeds;
the browser lab is where to confirm the result with real timing.

```bash
npm run lab:sim                                                   # every scenario, the standard variants, seeds 1-5
npm run lab:sim -- --scenarios up-stalls,stalls --variants legacy/trim,bounded/catchup --seeds 1-10
```

Scenarios are in `lab/sim/scenarios.ts`; results go to `lab/results/<time>-sim/report.{md,json}`. Besides the browser lab's
figures it measures the **screen error**: where the ship was drawn after input *N* against where the server put it when it
applied or discarded *N*, which is what the player was misled by. Smoothing that only hides an error makes this larger, not smaller.

`npm run lab:sim` draws the others with `fixed` unless given `--interpolation <strategy>`: the bots steer by what they see, so
prediction variants are compared with the drawing held the same.

`npm run lab:residual` and `npm run lab:combat` are the combat laboratory: boost and collisions under late delivery, and
whether a shot that hits on screen hits on the server, by scripted trials and bot duels. See
[multiplayer-combat.md](multiplayer-combat.md#how-to-repeat-this).

`npm run lab:interp` is the interpolation lab: it records player 1's snapshot deliveries, frame times and the server's truth, and
replays the same trace through every strategy. See [multiplayer-interpolation.md](multiplayer-interpolation.md#how-it-was-measured).

In the offline tables a figure is the mean over the seeds, with the range in brackets. The **max** columns (correction max, snap
max, jump max, screen err max, recovery max) are different: each cell is the largest value seen in any run, then `(mean N)`, the
mean of every run's own largest. Reading the mean of the maxima as "the largest correction" understates it.

## Tests

```bash
npm run test:lab     # also part of npm test
```

Command parsing, the shaper against a hand-turned clock, jump detection, the autopilot, every scenario file, reports, real
clients against the real server through both proxies, the offline lab (deterministic, and the recommended prediction ahead of
the old one in the standard stall scenarios), and the interpolation lab (a replay matches its live run to the bit, rendering
cannot change a game, the baseline is clean on a healthy link).

## Layout

```text
lab/shared/     conditions, commands, measurements, page messages
lab/server/     shaper, proxies, network, controller, tours, recorder, hub, CLI
lab/web/        console page, lab client (autopilot, probe, overlays), server view
lab/sim/        offline lab: simulated links and clock, scenarios, matrix report
lab/packet/     packet lab: root helper, installer, run script, edge relay, probe, validation, capture, layer summary
lab/scenarios/  tours            lab/presets.json   named conditions            lab/netem.sh   older packet-level tool
```
