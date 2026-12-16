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

A gap between rendered and authoritative is normal: remote things are drawn 100 ms in the past on purpose, plus the link's delay.

## Commands

Type them at the `lab>` prompt, in the console page's command box, or send them from elsewhere:

```bash
curl -s -X POST --data "net p2 latency=200 loss=5" http://127.0.0.1:8899/cmd
```

Targets are `all`, `p1`…`p4`, or a list like `p1,p3`.

| Command | Does |
| --- | --- |
| `net <target> [up\|down] [stream] key=value…` | set `latency=<ms>`, `jitter=<ms>`, `loss=<%>`, `bw=<kbit/s or 2m>`; `0` turns one off. Default: both directions, message layer |
| `preset <name> <target>` | a named condition from `lab/presets.json` (replaces the target's message-layer settings) |
| `stall <target> <seconds> [up\|down]` | hold everything, connection left open |
| `drop <target> <seconds>` | reset the TCP connection and refuse reconnects for that long |
| `clear [target]` | back to a clean link |
| `view split\|server\|p1…p4` | change the console view |
| `overlay predicted\|authoritative\|rendered\|all on\|off` | toggle overlays |
| `bot <target> on\|off` | off: click that client's view and fly it yourself |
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
| **packet** (genuine transport level) | the operating system: `lab/netem.sh` | real packet loss and everything TCP does about it: retransmission, congestion control, head-of-line blocking | be driven from the lab's commands |

- Message **loss** asks "what does the game do when an update is simply absent?". That is relevant for a server that skips
  updates under load, or a future unreliable transport. It is *not* what a lossy network does to this game today, which is a
  pause followed by a burst: approximate that with `stall`, or produce it for real with netem.
- Jitter never reorders: a late item holds back those behind it, as TCP does.
- Only `snap` and `in` are ever lost. Everything else in the protocol is delayed but always delivered.
- Byte counts are TCP payload (WebSocket framing included, TCP/IP headers not).

### Real packet loss with netem (Linux)

```bash
sudo lab/netem.sh apply p2 delay=60 jitter=20 loss=2
sudo lab/netem.sh show
sudo lab/netem.sh clear
```

Run it on the machine running the lab (Linux, or with the lab and browser both inside WSL), and use `mark` so the report says
when it was on. On Windows alone, a packet-level tool such as [clumsy](https://jagt.github.io/clumsy/) can filter a player's
port (`tcp.DstPort == 9102 or tcp.SrcPort == 9102`).

`netem.sh` has been checked in a throwaway network namespace in WSL, with echo servers on the player ports: delay and rate
applied to the chosen ports only, and `clear` removed them. It has not been run under a live lab, and packet loss was not
exercised. The clumsy filter above has not been tried.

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

`settleSeconds` at the start of each step are left out of the figures. Every file is checked before anything runs.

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
| reconcile | how far the predicted position moved when a snapshot was applied |
| own / remote / world jumps per minute | drawn movement a ship cannot make (more than top speed × 1.25 × movement time + 8 px), or an asteroid departing from its own velocity by more than 8 px. Movement time is the frame time, except for your own ship, which advances in whole 60 Hz ticks and is judged by the ticks it ran that frame. Respawns and new objects are not counted |
| rtt | the game's own ping, so it includes message-layer delay. The game smooths it over about 10 s, so a step's first seconds still carry the previous step's value |
| down / up kbit/s | bytes on that player's TCP connection |
| server input queue, starved ticks | inputs waiting at the server (mean, and the most); ticks on which the server had none and repeated the last |

A step's event list also follows each player's seat: `connection lost` and `resumed its seat` with the ship, score and lives it
had then, `rejoined in a new seat`, `server removed the seat`, and `DUPLICATE` when one name holds two seats.

The first figures are recorded in [multiplayer-lab-baseline.md](multiplayer-lab-baseline.md) and `lab/baseline/`. What changed
when stall handling was fixed is in [multiplayer-recovery.md](multiplayer-recovery.md).

### Trusting the numbers

- **The machine must be quiet.** Five WebGL pages, a server and two proxies share it. Each step records the server's tick rate
  and the longest freeze of the lab's own process; a step is marked **DISTURBED** if the server fell under 58 Hz or anything
  froze for 100 ms. Do not use disturbed steps as a baseline. Games, backups and builds are enough to cause it.
- Compare runs made the same way (headless or headed, same machine, same GPU).
- On Windows the lab keeps one CPU core busy so that its delays and the server's ticks are accurate to about a millisecond, as on
  a Linux server. A production server on Windows would tick in pairs about every 31 ms instead.
- The autopilot plays from what its own screen shows, so under bad conditions it flies differently, as a person would.
- Countdown and results screens are shortened to 1 s and 2 s to keep ships in the air.
- The lab's measurement channel and the server view are never impaired.

## Tests

```bash
npm run test:lab     # also part of npm test
```

Command parsing, the shaper against a hand-turned clock, jump detection, the autopilot, every scenario file, reports, and real
clients against the real server through both proxies.

## Layout

```text
lab/shared/     conditions, commands, measurements, page messages
lab/server/     shaper, proxies, network, controller, tours, recorder, hub, CLI
lab/web/        console page, lab client (autopilot, probe, overlays), server view
lab/scenarios/  tours            lab/presets.json   named conditions            lab/netem.sh   packet-level tool
```
