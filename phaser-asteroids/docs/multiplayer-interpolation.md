# Drawing other players and the world under bad downloads

How everything except your own ship is drawn in online play when snapshots arrive late, unevenly or not at all, and why. Your own
ship is predicted and is covered in [multiplayer-prediction.md](multiplayer-prediction.md). Measured with the
[network laboratory](multiplayer-lab.md), offline over recorded snapshot traces and in the browser.

## Summary

- The game now draws with **`hybrid`**. The original strategy is kept as **`fixed`**, the comparison baseline.
- On a healthy link the two draw the same picture. `hybrid` draws 1 ms later at the median (119 vs 118 ms behind the server), with
  no underruns and no jumps. Live, it also removes a stutter of other players' new shots that `fixed` shows on every link (65 to
  225 small jumps a minute).
- On a jittery or consistently bad download, `hybrid` lengthens its delay instead of running dry. At 40±40 ms jitter that costs
  +19 ms; at 250±120 ms it costs +106 ms (0.16 % of frames still run dry), against 44.5 % of frames run dry and 3716 visible jumps a minute with `fixed`. When a
  link turns bad during play, it takes about a second to catch up: 3.6 % of frames run dry against 41 % with `fixed`.
- During short interruptions (0.1 to 0.5 s), steady movers (asteroids, shots, power-ups, UFOs) carry on along their paths. Ships
  stop after 100 ms, and what was off is faded out. The largest visible jump falls from 216 to 36 px, and asteroid and shot errors
  fall to a few pixels.
- No strategy fixes a long stall (2 s and more): there is nothing to draw from. `hybrid` keeps the world moving for up to 1 s and
  then holds it, and the catch-up on return is still a jump.
- Rendering cannot change the game. The server never sees it, and offline runs where the bots steer by snapshots instead of by the
  screen end identically under every strategy.

## How remote things are drawn

The server sends a snapshot every 2 ticks (30 a second). The client estimates the server's current tick (`ServerClock`) and draws
the world some ticks in the past, between the two snapshots around that time (`SnapshotBuffer.bracket`). When the time drawn passes
the newest snapshot, the buffer has **underrun**: something has to be guessed or held.

All of this is in `src/net/client/interpolation.ts` (`Interpolator`). `OnlineGame` asks it for each frame's remote world and for the
tick to release events at (sounds, kill feed), so events stay in step with the picture whatever the delay. The interpolator only
reads snapshots, never writes them, and nothing it computes is sent anywhere.

### What moves how

| Kind | Motion | In snapshots | Edges |
| --- | --- | --- | --- |
| Ships | no inertia: start, stop and turn at once; 300 px/s, ×2.5 boosted. Under the `catchup` input policy a late player's ship waits, then takes two commands a tick (≤ 50 px a snapshot) | position, rotation, lives, respawning | clamped at the walls |
| Asteroids | straight, constant speed | position | removed off-screen, split when hit |
| Shots, UFO shots | straight, 500 px/s | position and velocity | removed when spent |
| UFOs | eased turns | position | wrap (period width + 2 r) |
| Power-ups | slow drift | position | wrap |

## Strategies

Every strategy is a set of options (`InterpolationStrategy`). Named sets are in `INTERPOLATION_STRATEGIES`; the lab can change any
option by name (`hybrid:asteroid=2000,smoothingMs=0`).

| Name | Delay | Past the newest snapshot | Curves, tracking | Smoothing |
| --- | --- | --- | --- | --- |
| `fixed` (baseline) | 6 ticks (100 ms) behind the estimated server tick | held | straight lines; original rules | none |
| `adaptive` | adaptive, 100 to 250 ms, slewing up to 10 % slow | held | as `fixed` | none |
| `extrapolate` | fixed | everything carried on 250 ms | as `fixed` | none |
| `velocity` | fixed | held | Hermite curves (shots straight); `aware` tracking | none |
| `smooth` | fixed | everything carried on 250 ms | as `fixed` | 60 ms |
| `elastic` | adaptive, and the drawn clock waits at the newest snapshot, then runs up to 25 % fast | never | as `fixed` | none |
| **`hybrid`** (default) | adaptive, 100 to 250 ms, slewing up to 25 % slow | ships 100 ms, UFOs 500 ms, asteroids, shots and power-ups 1 s | straight lines; `aware` tracking | 60 ms, up to 250 px |
| `lagged` | as `hybrid` | as `hybrid`, but ships wait at their newest snapshot and then replay their path at 1.5× | as `hybrid` | as `hybrid` |

What the options do:

- **Adaptive delay.** A `LatenessMeter` keeps the last 90 snapshots' lateness (estimated server tick at arrival minus the
  snapshot's tick). The delay wanted is the 95th percentile plus one tick, never below the original 6 ticks or above 15 (250 ms).
  The drawn clock reaches it smoothly: it runs slow (up to `slow`: 10 % for `adaptive`, 25 % for `hybrid`) to lengthen the delay,
  fast (up to 5 %) to shorten it (starting once it is more than a tick too long, then all the way down: stopping a tick short
  left the first live runs drawing 17 ms later than needed after every bad spell), and jumps only when it is more than 30 ticks out. After a silence, the backlog that arrives in
  one burst is not counted as lateness: a stall is not a slow link.
- **Bounded extrapolation.** Past the newest snapshot an entity moves on with its known velocity (shots) or the velocity between
  its last two snapshots, for up to its kind's bound. After that it is held where it got to. A ship carried on is never turned.
- **`aware` tracking.** Wrapping UFOs and power-ups slide the short way round instead of sweeping across the screen. A ship that
  lost a life or respawned between two snapshots is placed, not slid. A shot new in the later snapshot is drawn on its own path at
  the time drawn, not at the later snapshot's position. `legacy` tracking is the original rules, kept for `fixed`.
- **Hermite curves** use each end's velocity. Ships turn and stop with no inertia, so a curve overshoots them; for UFOs it made no
  measurable difference. `hybrid` uses straight lines everywhere.
- **Smoothing.** When new snapshots arrive after something was drawn past the newest one, the client works out where the last frame
  would have drawn it with what is known now. The difference is kept as an offset that halves every 60 ms. An offset over the snap
  limit (250 px) is drawn at once: a correction that large is real news, not noise.
- **Catch-up (`lagged` only).** Per kind: never drawn past its newest snapshot; it waits, then plays the path it actually flew,
  faster, until it is back on the common clock. It is the server's `catchup` input policy seen from the other side.

## How it was measured

### Recorded traces

`lab:sim` runs the real server, rooms and four `OnlineGame` clients on a simulated clock over scripted links (see
[multiplayer-lab.md](multiplayer-lab.md#offline-lab)). With `trace: true` it records what player 1 received and when (every
snapshot, as bytes, with its arrival time), when each frame was drawn, and the server's truth for every tick (position of every
ship, asteroid, shot, UFO and power-up, with each ship's life).

`npm run lab:interp` replays those traces through each strategy. Every strategy sees exactly the same deliveries, frame times and
truth, so differences are the strategy's alone. A replay reproduces the live run exactly: the frame-by-frame drawn positions of a
replay and of the original run agree to the bit (checksum test in `lab/tests/remote.test.ts`).

```bash
npm run lab:interp -- --seeds 1-10 --save-traces lab/results/traces           # record and compare
npm run lab:interp -- --traces lab/results/traces --seeds 1-10 --strategies "fixed;hybrid;hybrid:asteroid=2000"
npm run lab:interp -- --closed-loop --seeds 1-3                               # every client draws with the strategy (no trace)
```

Scenarios (`INTERP_SCENARIOS` in `lab/sim/scenarios.ts`) trouble player 1's download, or the other players' uploads (which the
server's catch-up turns into stop-and-hurry ships):

| Scenario | Conditions |
| --- | --- |
| `healthy` | 20 ms each way, ±3 |
| `far` | 70 ms each way, ±8 |
| `jitter` | P1 down 40±40 ms |
| `bad-down` | P1 down 250±120 ms |
| `bad-onset` | P1 down turns from 20 to 250±120 ms 4 s in (as in the live tour) |
| `down-hiccups` | P1 down: twelve silences of 0.08 to 0.45 s |
| `down-stalls` | P1 down stalled 0.5, 2 and 6 s |
| `stalls` | P1 stalled both ways 0.5, 2 and 5 s |
| `others-hiccups` | P2 to P4 upload: short silences (their ships stop and hurry) |
| `others-stalls` | P2 upload stalled 0.5, 2 and 6 s; P3 both ways 2 s |
| `versus-mixed` | versus; P1 down 40±40 with hiccups; others' upload hiccups |
| `combat` | versus; stalls in every direction |

### Figures

For each drawn frame and each remote entity:

| Figure | Definition |
| --- | --- |
| drawn behind | the server's true tick minus the tick drawn (ms). It includes the link's fastest one-way delay (about 18 ms on `healthy`), which the client's clock cannot see. The live lab reports what the client can see instead: its estimate of the server tick minus the tick drawn, i.e. what rendering adds (100 ms for `fixed`) |
| underrun % | frames drawn past the newest snapshot |
| error | distance from the server's position **at the tick drawn** (60 Hz truth, interpolated between ticks; wrap-aware) |
| past-newest error | the same, only while drawn past the newest snapshot: the extrapolation error |
| jump | a frame-to-frame movement more than 8 px away from the movement the truth made between the same times (taken at snapshot rate), and itself over 8 px. A respawn is not a jump |
| frozen | moving in the truth (≥ 1 px) but drawn moving less than a tenth of that |
| recovery | after each interruption ends: until no underrun, every ship, asteroid and UFO within 8 px of where the snapshots received put it, no jump, for 200 ms (5000 if never) |

Error at the tick drawn does not charge for delay: a strategy can make it small by drawing further in the past. Read it next to
**drawn behind**. `elastic` shows why: through a 6 s stall its error stays under 18 px because it draws up to 6 s late.

Each figure is pooled over all seeds' frames before taking percentiles. Maxima are the largest of any run, not an average of each
run's largest. The healthy ship error (up to ~16 px) is not a fault: interpolating 30 snapshots a second between positions of a
ship that turns and boosts at 60 Hz misses by up to that much, and the exact figure moves with the sub-tick phase of the delay
(adaptive delay 6.0 to 6.75 ticks gives 7.0 to 11.4 px p95 on the same trace). Differences in ship error under ~4 px are noise.

## Results

### Offline: the four main candidates

Seeds 1 to 10, 30 to 48 s each, the same traces for every strategy (`lab/results/2026-12-17T07-25-23-137Z-interp`, not
committed: `lab/results` is ignored).

| scenario | strategy | drawn behind p50 / max ms | underrun % | ship err p95 / max px | asteroid err p95 / max | shot err p95 / max | UFO err p95 / max | jumps /min (largest px) | frozen % (worst of ship, asteroid, shot, UFO) | recovery max ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| healthy | fixed | 118 / 119 | 0 | 9.2 / 15 | 0.1 / 2.8 | 0.1 / 8.4 | 0.1 / 2.7 | 0 (0) | 0.11 | - |
| healthy | hybrid | 119 / 120 | 0 | 10.2 / 15.7 | 0.1 / 2.8 | 0.1 / 7.5 | 0.1 / 0.6 | 0 (0) | 0 | - |
| far | fixed | 164 / 168 | 0 | 6.5 / 12.5 | 0.1 / 2.8 | 0.1 / 8.4 | 0.1 / 2.1 | 0 (0) | 0.09 | - |
| far | hybrid | 167 / 168 | 0 | 8.5 / 13.9 | 0.1 / 2.8 | 0.1 / 6.4 | 0.1 / 0.3 | 0 (0) | 0 | - |
| jitter | fixed | 112 / 134 | 0.48 | 5.8 / 24.7 | 0.1 / 2.8 | 0.1 / 8.4 | 0.1 / 2.9 | 47 (19.1) | 0.1 | - |
| jitter | adaptive | 131 / 149 | 0 | 5.7 / 24.2 | 0.1 / 2.8 | 0.1 / 8.4 | 0.1 / 2.6 | 0 (0) | 0.12 | - |
| jitter | elastic | 118 / 134 | 0 | 5.9 / 23.5 | 0.1 / 2.8 | 0.1 / 8.4 | 0.1 / 2.7 | 0 (0) | 0.12 | - |
| jitter | hybrid | 131 / 149 | 0 | 5.7 / 24.2 | 0.1 / 2.8 | 0.1 / 8.4 | 0.1 / 0.3 | 0 (0) | 0 | - |
| bad-down | fixed | 313 / 374 | 44.5 | 16.1 / 97.5 | 5.7 / 20.3 | 34 / 70.7 | 5.8 / 12.6 | 3716 (82.1) | 32.15 | - |
| bad-down | adaptive | 419 / 480 | 0.18 | 7 / 16.2 | 0.1 / 2.7 | 0.1 / 9.2 | 0.1 / 2.7 | 1 (13.8) | 0.17 | - |
| bad-down | elastic | 353 / 388 | 0 | 6.2 / 18.7 | 0.1 / 2.7 | 0.1 / 8.4 | 0.1 / 3.3 | 0 (16.3) | 14.37 | - |
| bad-down | hybrid | 419 / 480 | 0.16 | 7 / 27.6 | 0.1 / 2.7 | 0.1 / 8.4 | 0.1 / 0.3 | 0 (25.6) | 0.03 | - |
| bad-onset | fixed | 305 / 374 | 41.37 | 17.2 / 172.1 | 6 / 35.1 | 40.6 / 135.6 | 6.5 / 24.5 | 3665 (100) | 30.42 | - |
| bad-onset | adaptive | 412 / 482 | 7.11 | 10.1 / 178.1 | 1.4 / 35 | 16.6 / 135 | 0.3 / 24.7 | 421 (100) | 5.3 | - |
| bad-onset | elastic | 347 / 388 | 0 | 6.3 / 18.7 | 0.1 / 2.8 | 0.1 / 8.4 | 0.1 / 0.6 | 0 (14.9) | 13.78 | - |
| bad-onset | hybrid | 416 / 514 | 3.63 | 9.1 / 167.4 | 0.1 / 29 | 0.1 / 8.4 | 0.1 / 0.9 | 14 (32.6) | 0.74 | - |
| down-hiccups | fixed | 118 / 150 | 5.17 | 9.5 / 226.7 | 0.5 / 52.5 | 8.3 / 185.6 | 2.1 / 33.3 | 190 (216) | 4.64 | 38 |
| down-hiccups | adaptive | 126 / 132 | 4.8 | 9.8 / 223.9 | 0.4 / 51.9 | 8 / 184 | 1.9 / 33.3 | 173 (222.7) | 4.32 | 25 |
| down-hiccups | elastic | 118 / 488 | 0 | 9.4 / 15.2 | 0.1 / 2.8 | 0.1 / 8.4 | 0.1 / 3 | 0 (0) | 5.09 | 8 |
| down-hiccups | hybrid | 127 / 137 | 4.73 | 10.2 / 222.3 | 0.2 / 21.5 | 0.1 / 8 | 0.5 / 6.7 | 26 (36.1) | 2.64 | 288 |
| down-stalls | fixed | 118 / 150 | 19.76 | 278.7 / 1059.7 | 33 / 718.3 | 0.1 / 1208.3 | 107 / 274.1 | 51 (1050.5) | 20.54 | 38 |
| down-stalls | elastic | 119 / 6038 | 0 | 9.4 / 17.9 | 0.1 / 2.7 | 0.1 / 8.4 | 0.1 / 3.1 | 18 (1045.4) | 19.82 | 22 |
| down-stalls | hybrid | 123 / 130 | 19.72 | 288.7 / 1090.3 | 1.7 / 669.2 | 0.1 / 708.3 | 59.1 / 225.3 | 62 (1081.4) | 19.99 | 288 |
| stalls | fixed | 118 / 150 | 18.25 | 188.4 / 583.4 | 65.2 / 544.1 | 8.3 / 960.6 | 27.4 / 379.3 | 53 (944.2) | 16.24 | 38 |
| stalls | elastic | 119 / 5038 | 0 | 5.1 / 17.9 | 0.1 / 2.7 | 0.1 / 8.4 | 0.1 / 3 | 23 (944.2) | 21.24 | 22 |
| stalls | hybrid | 123 / 128 | 18.2 | 173.8 / 583.9 | 5.5 / 447.5 | 0.1 / 458.8 | 3.1 / 368.6 | 74 (583.9) | 15.44 | 288 |
| others-hiccups | fixed | 118 / 119 | 0 | 9.1 / 19.9 | 0.1 / 2.7 | 0.1 / 8.4 | 0.1 / 2.8 | 0 (0) | 0.09 | - |
| others-hiccups | hybrid | 119 / 120 | 0 | 10.2 / 21 | 0.1 / 2.7 | 0.1 / 7.5 | 0.1 / 0.4 | 0 (0) | 0 | - |
| others-stalls | fixed | 118 / 119 | 0 | 9.1 / 19.4 | 0.1 / 2.8 | 0.1 / 8.4 | 0.1 / 2.8 | 0 (0) | 0.11 | - |
| others-stalls | hybrid | 119 / 120 | 0 | 10.2 / 22.3 | 0.1 / 2.8 | 0.1 / 7.5 | 0.1 / 0.5 | 0 (0) | 0 | - |
| versus-mixed | fixed | 112 / 178 | 3.72 | 5.3 / 239 | 0.1 / 51.8 | 0.5 / 206.5 | 1.3 / 40.7 | 174 (241.7) | 5.63 | 255 |
| versus-mixed | adaptive | 132 / 159 | 2.93 | 5.2 / 235.6 | 0.1 / 50 | 0.1 / 204.2 | 0.3 / 40.3 | 103 (241.7) | 5.19 | 25 |
| versus-mixed | elastic | 118 / 522 | 0 | 4.6 / 138.1 | 0.1 / 2.7 | 0.1 / 8.4 | 0.1 / 3.3 | 0 (0) | 5.48 | 8 |
| versus-mixed | hybrid | 132 / 173 | 2.93 | 6 / 182.9 | 0.1 / 21.7 | 0.1 / 8.4 | 0.2 / 4 | 11 (33) | 1.27 | 272 |
| combat | fixed | 118 / 150 | 15.45 | 20 / 397.6 | 50 / 369.3 | 8.4 / 960.5 | 95.4 / 235.1 | 40 (958.3) | 12.33 | 38 |
| combat | elastic | 119 / 3038 | 0 | 4.4 / 140.7 | 0.1 / 2.8 | 0.1 / 8.4 | 0.1 / 3 | 31 (958.3) | 16.4 | 22 |
| combat | hybrid | 121 / 127 | 15.42 | 14.6 / 370.2 | 2.4 / 248.9 | 0.1 / 459.8 | 57.9 / 189.5 | 60 (458.3) | 8.68 | 288 |

`adaptive` matches `fixed` in the stall scenarios except for a slightly longer delay; those rows are left out. The full table,
every strategy, is in the report.

### Offline: extrapolation

Error while drawn past the newest snapshot (px, p95 / max), with how often and how long that happened:

| scenario | strategy | underruns /min | longest underrun ms | frames extrapolating % | frames holding % | ship | asteroid | shot | UFO |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| jitter | fixed | 17.1 | 17 | 0 | 0.48 | 1.9 / 3.6 | 0.3 / 0.5 | 1.7 / 2.4 | 0.3 / 0.5 |
| jitter | extrapolate | 17.1 | 17 | 0.48 | 0.02 | 2 / 5.3 | 0.1 / 0.2 | 0.1 / 1 | 0.1 / 0.1 |
| jitter | hybrid | 0 | 0 | 0 | 0 | - | - | - | - |
| bad-onset | fixed | 313.6 | 1633 | 0 | 41.37 | 26.1 / 172.1 | 9.1 / 35.1 | 55 / 135.6 | 12 / 24.5 |
| bad-onset | hybrid | 10.2 | 1150 | 3.63 | 1.72 | 47 / 167.4 | 6.4 / 29 | 0.1 / 8.1 | 0.6 / 0.9 |
| down-hiccups | fixed | 18 | 383 | 0 | 5.17 | 66.7 / 226.7 | 25.6 / 52.5 | 143.5 / 185.6 | 22 / 33.3 |
| down-hiccups | extrapolate | 18 | 383 | 4.54 | 0.96 | 75.2 / 246.5 | 4.7 / 19.9 | 18.5 / 60.6 | 6.3 / 8.9 |
| down-hiccups | hybrid | 16.5 | 367 | 4.73 | 2.58 | 63.3 / 222.3 | 3.6 / 21.5 | 0.1 / 8 | 4.9 / 6.7 |
| versus-mixed | fixed | 27.6 | 417 | 0 | 3.72 | 70.5 / 239 | 25 / 51.8 | 142.4 / 206.5 | 34.1 / 40.7 |
| versus-mixed | extrapolate | 27.6 | 417 | 3.24 | 0.76 | 69.2 / 166.5 | 5.2 / 28.4 | 17.4 / 81.5 | 9.3 / 15.9 |
| versus-mixed | hybrid | 10.5 | 417 | 2.93 | 1.65 | 53.5 / 182.9 | 2.6 / 21.7 | 0.1 / 8.3 | 1.2 / 4 |
| stalls | fixed | 4.5 | 4933 | 0 | 18.25 | 447.6 / 583.4 | 373.2 / 544.1 | 685.6 / 960.6 | 369.4 / 379.3 |
| stalls | hybrid | 4.5 | 4933 | 6.08 | 17.53 | 433.3 / 583.9 | 277.8 / 447.5 | 183.8 / 458.8 | 358.1 / 368.6 |
| combat | fixed | 4.1 | 2933 | 0 | 15.45 | 247.7 / 397.6 | 208.2 / 369.3 | 652.1 / 960.5 | 204.9 / 235.1 |
| combat | extrapolate | 4.1 | 2933 | 1.7 | 13.86 | 193.8 / 360.2 | 182.2 / 339.3 | 527.1 / 835.5 | 181.5 / 212.3 |
| combat | hybrid | 4.1 | 2933 | 6.82 | 14.79 | 223.8 / 370.2 | 106.6 / 248.9 | 150.9 / 459.8 | 158 / 189.5 |

Bounds were chosen by sweeping each kind separately (ship 0, 100, 250 ms; asteroids 250 to 2000; shots 250 to 1000; UFOs 100 to
500). Asteroids, shots and power-ups move in straight lines at a steady speed, so carrying them on is nearly free until something
hits them. Asteroid error p95 in `stalls` fell from 29 px at 500 ms to 5.2 at 1 s and 1.9 at 2 s; 1 s was kept, because an asteroid
destroyed during the interruption is carried on for as long as the bound (below). Shots at 1 s nearly halved the largest error in
`combat` (835 px at 250 ms, 960 held, 460 at 1 s); a shot's life is short enough that longer adds nothing. UFOs ease their turns: 500 ms beat 250 and 100.
Ships are the opposite: carried on 250 ms, their p95 error in `combat` was 39 px against 13 at 100 ms and 20 at 0. A ship with no
inertia that is carried on past a turn or a stop is drawn somewhere it never went; 100 ms covers a snapshot or two of jitter and
no more.

### Offline: other options

| scenario | strategy | drawn behind p50 / max ms | underrun % | ship err p95 / max px | asteroid err p95 / max | shot err p95 / max | UFO err p95 / max | jumps /min (largest px) | frozen % | recovery max ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| jitter | velocity | 112 / 134 | 0.48 | 6.1 / 24.7 | 0.1 / 2.8 | 0.1 / 8.4 | 0.1 / 0.5 | 50 (20.6) | 0.03 | - |
| bad-down | extrapolate | 313 / 374 | 44.5 | 11.8 / 127.7 | 0.2 / 17.5 | 0.1 / 8.4 | 0.2 / 3.2 | 825 (133.7) | 8.57 | - |
| bad-down | smooth | 313 / 374 | 44.5 | 17.6 / 127.6 | 0.7 / 17.5 | 0.1 / 8.4 | 0.5 / 3.3 | 587 (139.9) | 5.99 | - |
| down-hiccups | velocity | 118 / 150 | 5.17 | 9.6 / 226.7 | 0.4 / 52.5 | 6.4 / 185.6 | 2.1 / 33.3 | 191 (216.3) | 4.64 | 55 |
| down-hiccups | smooth | 118 / 150 | 5.17 | 9.6 / 246.5 | 0.2 / 19.9 | 0.1 / 60.6 | 0.7 / 8.9 | 65 (237.1) | 1.49 | 222 |
| down-hiccups | lagged | 127 / 137 | 4.73 | 13.4 / 241.5 | 0.2 / 21.5 | 0.1 / 8 | 0.5 / 6.7 | 48 (31.2) | 5.84 | 722 |
| combat | lagged | 121 / 127 | 15.42 | 18.3 / 395.6 | 2.4 / 248.9 | 0.1 / 459.8 | 57.9 / 189.5 | 64 (458.3) | 8.68 | 288 |

Sweeps around `hybrid` on the same traces (ten seeds each). They were made before the last two changes: the slew going from 10
to 25 %, and shortening carried on down to the delay wanted instead of stopping a tick above it. Those move most of these by
under 2 px and 5 ms. The exception is `bad-down` underrun, now 0.16 % where this table says 0.09 %:

| Change | Effect |
| --- | --- |
| delay at most 9 ticks (150 ms) instead of 15 | `bad-down`: 6.75 % underrun instead of 0.09 %, drawn 376 ms behind instead of 421 |
| at most 12 ticks | `bad-down`: 0.14 % underrun, 417 ms. Everywhere else the same as 15 |
| 90th percentile instead of 95th | `bad-down`: 0.64 % underrun, 406 ms |
| minimum 4 ticks (67 ms) instead of 6 | healthy: drawn 85 ms behind instead of 119, but `down-hiccups` 5.8 % underrun |
| no smoothing | recovery 22 to 25 ms instead of ~290, but the largest jump in `down-hiccups` 222 px, in `versus-mixed` 189 |
| smoothing 120 ms | fewest jumps, but ship error p95 up and recovery ~470 ms |
| snap limit 120 px (instead of 250) | `down-hiccups` largest jump 222 px instead of 38; `versus-mixed` 189 instead of 33; `combat` asteroid 249 instead of 43 |
| wait at the newest snapshot up to 3 or 6 ticks, then run 10 % fast | `down-hiccups` 3 to 11 jumps a minute, largest 24 px, but drawn up to 330 ms behind at p95 and up to several seconds in `combat` |
| Hermite curves for UFOs | identical figures |
| slew 10 % (as `adaptive`) or 50 % instead of 25 % | `bad-onset`: 7.05 % or 2.51 % underrun instead of 3.59 %. Elsewhere at most +3 ms (25 %) or +7 ms (50 %) p95 delay. 50 % is visible slow motion |
| ship catch-up (`lagged`) | largest ship jump in `down-hiccups` 31 px instead of 38, but ship error p95 13.8 instead of 10.4 and recovery 722 ms |

### Live: the browser lab

The `interpolation` tour (`lab/scenarios/interpolation.json`), headless, on this development machine: three runs of each
strategy, 2.5 min each. The `fixed` runs alternated with three `hybrid` runs of an earlier setting; the `hybrid` rows are three
later runs of the final setting. All 18 steps of every run were clean (none DISTURBED). Figures are player 1's (the one with
the troubled download; in the last three steps, the one watching the others). Where three runs gave different figures the range
is shown. Every **max**, **longest** and **largest** is the largest of any run.

"Drawn behind" here is the client's estimate of the server tick minus the tick drawn: what rendering adds on top of the link (the
offline figure includes the link's fastest one-way delay as well). Errors are against the lab server's own truth for the tick
drawn, sent every tick over the lab's unimpaired channel. Recovery: after an underrun, until every remote ship is within 24 px and
every asteroid within 8 px of the truth.

| step | strategy | clean runs | drawn behind p50 / max ms | underrun % | longest underrun ms | remote ship err p95 / max px | asteroid err p95 / max px | jumps /min remote · asteroid · shot | largest jump px | recovery max ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Baseline | fixed | 3/3 | 100 / 100 | 0 | 0 | 6.7–7.5 / 12.5 | 0.1 / 1.3 | 0 · 0 · 65–225.1 | 9 | 0 |
| Baseline | hybrid | 3/3 | 100.7–100.8 / 104.8 | 0 | 0 | 6.1–7.9 / 12.5 | 0.1 / 1.9 | 0 · 0 · 0 | 0 | 0 |
| P1 download uneven (40±40 ms) | fixed | 3/3 | 100 / 100 | 0.09–0.53 | 18.6 | 6.2–8.8 / 12.5 | 0.1 / 1.7 | 0–3 · 0 · 96–282.3 | 17.1 | 0 |
| P1 download uneven (40±40 ms) | hybrid | 3/3 | 116.2–117.6 / 133.5 | 0 | 0 | 4.7–6.2 / 12.5 | 0.1 / 2.4 | 0 · 0 · 0 | 0 | 0 |
| P1 download bad (250±120 ms) | fixed | 3/3 | 100 / 100 | 56–56.19 | 1374.5 | 22.1–24.8 / 125.1 | 9.7–10.3 / 33 | 373.5–422.7 · 433.6–1014.6 · 2536.1–4092.4 | 83.3 | 0 |
| P1 download bad (250±120 ms) | hybrid | 3/3 | 217.6–219.5 / 329.6 | 4.05–4.45 | 783.5 | 9.2–10.6 / 134.1 | 0.1 / 5.5 | 0–2.7 · 0 · 0 | 15.1 | 0 |
| P1 download hiccups (0.15-0.45 s) | fixed | 3/3 | 100 / 100 | 6.86–7.84 | 395.4 | 9.5–10.6 / 199.7 | 0.9–2.8 / 53.8 | 33–42 · 36–72 · 126–390.1 | 192.1 | 0 |
| P1 download hiccups (0.15-0.45 s) | hybrid | 3/3 | 106.7–111 / 430.9 | 4.63–4.9 | 379.9 | 10.7–11.7 / 124.4 | 0.1–0.2 / 10.9 | 0–15 · 0 · 0 | 19.3 | 124.2 |
| P1 download stalled 2 s | fixed | 3/3 | 100 / 100 | 13.74–13.87 | 1940.4 | 84.8–228.2 / 553.3 | 0.2–60.6 / 277.9 | 12.9 · 0–4.3 · 94.3–128.6 | 549.9 | 0 |
| P1 download stalled 2 s | hybrid | 3/3 | 101.6–110.7 / 117.7 | 13.63–13.87 | 1942.5 | 25.4–138.3 / 224.4 | 0.9–3.6 / 161.6 | 8.6–47.1 · 4.3–47.2 · 0 | 96 | 244.5 |
| Others' uploads hiccup (catch-up) | fixed | 3/3 | 100 / 100 | 0 | 0 | 4.4–7.7 / 12.5 | 0.1 / 2.2 | 0–33.3 · 0 · 86.6–113.4 | 12.6 | 0 |
| Others' uploads hiccup (catch-up) | hybrid | 3/3 | 101.1–110.4 / 111.6 | 0 | 0 | 6.1–7.9 / 24.2 | 0.1 / 2.3 | 0–20 · 0 · 0 | 10.2 | 0 |
| P2 upload stalled 2 s (catch-up) | fixed | 3/3 | 100 / 100 | 0 | 0 | 6.6–7.9 / 12.5 | 0.1 / 3.7 | 0 · 0 · 51.5–90 | 9.5 | 0 |
| P2 upload stalled 2 s (catch-up) | hybrid | 3/3 | 101.5–110.6 / 111.5 | 0 | 0 | 6.1–8 / 13.3 | 0.1 / 2.7 | 0 · 0 · 0 | 0 | 0 |
| Everyone's download uneven (25±25 ms) | fixed | 3/3 | 100 / 100 | 0 | 0 | 4.9–8 / 12.5 | 0.1 / 2.7 | 0 · 0 · 60–140 | 10.6 | 0 |
| Everyone's download uneven (25±25 ms) | hybrid | 3/3 | 107.6–109.2 / 118.1 | 0 | 0 | 4.9–7 / 15.7 | 0.1 / 3.5 | 0 · 0 · 0 | 0 | 0 |

What the live runs add to the offline results:

- **A stutter `fixed` shows on every link.** With the original rules, a new shot is drawn standing still at its first snapshot's
  position until the next one, then sets off: 65 to 225 small jumps a minute (about 9 px) even on the clean baseline. `aware`
  tracking places it on its path; `hybrid` shows none.
- **A link that turns bad mid-game.** The live step switches the download from 20 ms to 250±120 ms while playing, which the
  offline `bad-down` scenario did not (it starts bad). That is how `bad-onset` was added. With the clock slewing at most 10 % (the
  first three `hybrid` runs, kept in `lab/results/live-slow010`), the step ran dry 8.6 to 9.1 % of frames, the longest spell 1.4 s.
  At 25 %, 4.1 to 4.5 % and 0.78 s. `fixed` ran dry 56 % of frames.
- **Delay that did not come back.** The next three runs (`lab/results/live-hysteresis`) showed `hybrid` drawing about 116 ms
  behind on every clean step after the bad ones, never 100: shortening stopped a tick above the delay wanted. It now carries on
  down; those steps are back to 101 to 111 ms (the rest is the lateness window still holding the bad spell's samples).
- **Others' catch-up.** The remote jumps in "Others' uploads hiccup" (up to ~27 a minute, at most 10 px, with both strategies)
  are the server moving a late ship two commands a tick: faster than a ship can fly, so the live jump detector counts it. It is
  drawn as it happened. The same ship's error peaked at 24.2 px with `hybrid` against 12.5 with `fixed`.
- **Not every worst case improves.** On the bad-download step the largest remote-ship error was 134 px with `hybrid` against 125
  with `fixed` (p95 9 to 11 px against 22 to 25). Once in a while a ship carried on for 100 ms past a turn, or held, is further off
  than `fixed`'s held ship. That is the price of the 100 ms ship bound.
- **The 2 s download stall** still ends in a jump with both: up to 550 px with `fixed`, 96 px in the final `hybrid` runs but 467 to
  498 px in the earlier ones. How far depends on what the ships did during the stall; there is no information to draw from.
- On the clean steps the two are indistinguishable apart from the delay: `hybrid` draws about 1 ms later on the baseline (5 ms at
  most), and 8 to 18 ms later on links with uneven delay, where `fixed` runs dry.

## Recommendation: `hybrid`

| Option | Value | Why |
| --- | --- | --- |
| delay | adaptive, 100 to 250 ms, 95th percentile + 1 tick, slewing up to 25 % slow and 5 % fast | the original delay on a good link; runs dry 0.16 % of frames at 250±120 ms instead of 44.5 %, and 3.6 % instead of 41 % when the link turns bad mid-game |
| extrapolation | ships 100 ms, UFOs 500 ms, asteroids, shots, power-ups 1 s | each kind for as long as its motion stays predictable |
| curves | straight lines | curves were no better for anything that moves in this game |
| tracking | `aware` | wrapping, respawns and new shots drawn where they are |
| smoothing | 60 ms half-life, snap above 250 px | corrections after an interruption slide in about 0.3 s instead of jumping |
| wait at newest snapshot (`waitBeyondTicks`) | off | trades jumps for seconds of delay during long stalls |
| ship catch-up | off | draws a ship behind its own shots and collisions |

Switch at run time with `?interpolation=fixed` (or any strategy name) on the game's URL, `interp <target> <strategy>` in the lab,
and `--interpolation <strategy>` on `lab`, `lab:tour` and `lab:sim`.

## Limitations and trade-offs

- **Latency on a bad link.** `hybrid` puts accuracy before latency: on a 250±120 ms download it draws others about 420 ms behind the
  server instead of about 310 (the link's own delay included). That is what avoiding 44.5 % of frames run dry costs. The ceiling is 250 ms of rendering delay on
  top of the link's own; above that it underruns again. With a 150 ms ceiling, 6.75 % of frames run dry.
- **A link that suddenly worsens.** The delay is lengthened by running the drawn world up to 25 % slow, so for about a second
  after the download turns bad everything moves visibly slower; it still runs dry for part of that second (3.6 % of frames in
  `bad-onset`, 4.1 to 4.5 % live). The rest is the client's server-clock estimate, which follows a longer delay only gradually. That
  clock is shared with prediction, so it was left alone here.
- **Long stalls still jump.** After a 2 s or longer interruption there is nothing to draw from. Ships hold after 100 ms, the rest
  after its bound, and on return everything is drawn where it now is: up to ~1100 px for a ship in `down-stalls`, as with `fixed`.
  Waiting instead (`elastic`, `waitBeyondTicks`) avoids the jump but draws the game seconds late, which hides the problem rather
  than fixing it and is worse to play against.
- **Phantoms.** Something destroyed during an interruption is carried on for its bound before the snapshot that removes it arrives:
  an asteroid for up to 1 s, a shot that already hit for up to 1 s. With `fixed` the same asteroid is frozen in place instead. The
  share of frames drawing something the server no longer has is identical across strategies (the same snapshots decide what
  exists); only where it is drawn differs.
- **Corrections take time.** Smoothing means that after an interruption, something drawn off-course slides back over a few hundred
  milliseconds (recovery about 290 ms instead of about 40). Over 250 px it is drawn at once. The overlay shows each offset still
  being faded.
- **Jump counts with smoothing.** A large correction faded over several frames can count as several smaller jumps, so `hybrid`
  has more jumps a minute than `fixed` in the stall scenarios (74 vs 53 in `stalls`) while its largest is smaller (584 vs 944 px).
  Judge by the largest and by the error.
- **Ships are interpolated, not predicted.** Another player's ship is drawn 100 ms or more in the past, and when it stops arriving
  it stops after 100 ms. Showing it where it is now would need its inputs, which it is not the client's to know.
- **The catch-up policy is shown faithfully.** When another player's commands are late, the server stops their ship and then moves
  it at double rate; at most 50 px between snapshots, it is drawn as that, a stop and a hurry, not smoothed into something that
  did not happen (0 jumps in `others-hiccups` and `others-stalls` with every strategy).
- **Healthy-link phase error.** Interpolating 30 Hz snapshots misses a turning, boosting ship by up to ~16 px against the 60 Hz
  truth, with every strategy. Sending snapshots every tick would halve it at twice the download.
- **The prediction lab now pins `fixed`.** The bots steer by what they see, so another interpolation flies other paths through the
  same conditions. With `hybrid`, 2 of 40 seeds of the two-way `stalls` scenario ended with one own-ship snap of 122 and 135 px,
  which `fixed` did not show over the same 40 seeds. The renderer cannot cause this directly: with the bots steering by snapshots
  the games are identical. It is the prediction onset snap described in
  [multiplayer-prediction.md](multiplayer-prediction.md#trade-offs), reached by a different path (likely the bot still dodging
  asteroids it sees moving during the stall). `npm run lab:sim` uses `fixed` unless given `--interpolation`, so the prediction
  tables stay reproducible.

## Rendering cannot change the game

- The server never hears about rendering. The interpolator only reads the snapshot buffer, and a test checks that no strategy
  writes to a snapshot (`multiplayer/tests/interpolation.test.ts`).
- Own-ship prediction, reconciliation and the commands sent do not read the remote world.
- `lab/tests/remote.test.ts` runs the troubled scenario with every strategy, the bots steering by the newest snapshot instead of the
  screen: every command every client sent, the final positions, lives, scores and hits are identical (a hash over all of it).
  With the bots steering by the screen, the games differ, so the test is not vacuous: a person also plays what they see.

## How to repeat this

```bash
npm run lab:interp -- --seeds 1-10 --save-traces lab/results/traces           # ~2 min: record 11 scenarios x 10 seeds and compare
npm run lab:interp -- --traces lab/results/traces --seeds 1-10 --strategies "fixed;hybrid"
npm run lab:tour -- interpolation --interpolation fixed                        # live, one strategy per run
npm run lab:tour -- interpolation --interpolation hybrid
npx vitest run multiplayer/tests/interpolation.test.ts lab/tests/remote.test.ts
```

Live runs of the same tour are comparable, not identical (real timing). Alternate the strategies, use only steps that are not
DISTURBED, and take worst cases as the largest of any run.
