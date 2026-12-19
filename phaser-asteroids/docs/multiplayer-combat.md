# Combat fairness and lag compensation

Two questions, in order. First, do the residual timing behaviours left by the late-input work
([multiplayer-prediction.md](multiplayer-prediction.md), "Intentional differences") give a player on a bad link, or one who
manipulates the timing of their inputs on purpose, a real advantage? Second, can a player hit what they see, how far does the
network decide that instead of aim, and what, if anything, should the server do about it?

The short answers:

- **Boost during catch-up was exploitable, and is fixed.** A lag switch timed to the boost press flew up to 157 px further per boost
  than on-time delivery. Boost travel is now counted in the ship's own commands as well as in world time, so no delivery schedule
  flies further boosted than on time. Natural hiccups now cost a boost a little (up to 12 px of a 2250 px boost), never gain.
- **Skipped intermediate collisions are real but negligible**: 0 to 0.9 skipped contacts a minute in the worst scenario, all
  asteroid and power-up grazes, none in versus. Not corrected; documented.
- **Without compensation, combat did not work as players see it.** A shot that the shooter's screen showed hitting a ship crossing
  at full speed missed on the server every time, on every connection including a LAN; 88-92 % of all seen hits in bot duels did
  not count on broadband. A player on a slower link than their opponent hit a third as often.
- **Bounded rewind fixes it** for projectiles and beams alike. Versus rooms now judge shots and beams against where each target ship
  was when the shooter's screen showed it, up to **250 ms**. Seen and counted hits agree on 93-100 % up to about a 140 ms round
  trip; asymmetric pairs even out; a player beyond the cap gets no more than the cap, whatever their client reports. The packet
  lab confirmed it shot by shot: seen hits that did not count fell from 59-82 % to 0-9 %.
- **The cost is paid by the target**, as in every rewind scheme: the target's screen shows the shot that hit it further away (on
  broadband 76 px from the ship at the moment of the hit, against 45-51 px before). Getting hit by shots that "missed" on your own
  screen was already the rule (93-99 % of hits, structural); compensation makes the distance larger, bounded by the cap.

## Part 1: the residual catch-up behaviours

`npm run lab:residual` (lab/sim/residual.ts) measures both on the real server: `boost` flies a ship that boosts every 8 s under each
delivery schedule and compares the path flown boosted; `skips` instruments the simulation's player update and collision pass in
the offline lab's scenarios and counts contacts that a catching-up ship's first command touched and its second left; `geometry`
works out how often a crossing of a given contact width is stepped over at a given step length.

### Boost: an exploit, fixed

Before: boost was a window of world time (3 s), and a catch-up tick plays two commands, so late commands landing inside the window
were flown boosted. Seeds 1-3, 15 boosts each:

| schedule | boosted steps per boost | gain per boost |
| --- | ---: | ---: |
| on time | 180 | - |
| natural hiccups, every 4 s on average (0.1-0.45 s each) | 180.3 | +2.2 px mean, +90 px worst single boost |
| natural hiccups, every 1.5 s | 180.5 | +4.1 px mean, +157 px worst |
| lag switch: hold 12 ticks from the press, then send | 189 | **+67.5 px every boost** |
| lag switch: hold 24 ticks from the press | 201 | **+157.5 px every boost** |
| lag switch: hold 30 ticks | 0 (the press falls in the trimmed backlog) | - |

A lag switch timed to the press is cheap to build (hold the upload for 0.4 s after pressing boost) and paid every boost.

The fix (src/core/player.ts): a boost also has `travel`, the same 3 s counted in the ship's own commands. A command flies boosted
only while both the world timer and its own budget have time left. On-time delivery spends both together, so local play and
on-time online play are bit-identical (the replay and ranked fixtures did not move). Catch-up cannot fly more than 180 boosted
commands, because each command spends the budget. A tick on which the server had no command at all (the ship waits) spends none
of it: `Room.nextInput` now says so (`null` instead of a stand-in idle command under `catchup`), and the client predictor mirrors it.

After, seeds 1-5:

| schedule | boosted steps per boost | gain per boost |
| --- | ---: | ---: |
| lag switch, hold 12, 18 or 24 ticks from the press | 180.0 | **0** |
| natural hiccups, every 4 s | 179.0 | -7.2 px (presses delayed into the cooldown: 13.8 boosts against 15) |
| natural hiccups, every 1.5 s | 178.3 | -12.4 px |
| worst single boost, any schedule | - | 0 |

The remaining loss is the old one: commands that arrive after the boost's world window has closed fly unboosted, and the catch-up
cushion leaves up to two commands owed. It is a small cost to the player with the bad link, never a gain.

Regression tests, multiplayer/tests/fairness.test.ts: no schedule flies further than on time; the lag switch timed to the press
gains nothing (fails on the old code: +67 px to +157 px); a waiting tick costs the boost none of its commands.

### Skipped intermediate collisions: measured, not corrected

A catching-up ship moves two commands in one tick and the collision pass runs once, so a contact shorter than the step can be
skipped. Per minute of play, four players, seeds 1-3:

| scenario | catch-up ticks /min | skipped asteroid contacts /min | skipped power-ups /min | skipped ship-shot contacts /min |
| --- | ---: | ---: | ---: | ---: |
| healthy | 28 | 0 | 0 | 0 |
| jitter | 2513 | 0.87 | 0 | 0 |
| bad upload | 1148 | 0.43 | 0.43 | 0 |
| upload hiccups | 227 | 0 | 0 | 0 |
| upload stalls | 29 | 0 | 0 | 0 |
| combat (versus) | 124 | 0 | 0 | 0 |

Geometry: crossing a ship-and-shot contact (50 px wide) head-on, an on-time step of 5 px already steps over 1.2 % of crossings at
the edge; a 10 px catch-up step 2.3 %; a boosted catch-up step (25 px) 8 %. Every skip is a graze. In the worst scenario it is under
one a minute, it is outweighed by the standing still that earned the debt, and in versus it did not happen once. Testing every
catch-up command would mean a second collision pass, which changes the simulation for everyone. Not worth it.

## Part 2: can you hit what you see?

### Where the error comes from

On a shooter's screen, three clocks meet:

- **The shooter's own ship and its shots are predicted ahead.** They are drawn where the server will have them once the
  commands in flight arrive: half a round trip plus the input cushion ahead of the server.
- **Other ships are interpolated behind.** They are drawn at least 100 ms in the past (`INTERPOLATION_DELAY_TICKS`, more when the
  adaptive delay grows), plus the half round trip the snapshot took.
- **The fire command arrives late.** The server plays it half a round trip (and its queue position) after the press.

So the shooter aims at a ship that is, on the server, `view lag` ticks further along its path, where view lag = interpolation delay +
down latency + up latency + queueing. At a LAN that is already about 150 ms. A ship at full speed (300 px/s) is 45 px away from where
it is drawn; the contact radius of a shot on a ship is 25 px. Projectile travel does not change this: the shot and the target both
move on the server from the moment the command is played, and leading a drawn target by its drawn velocity leads it correctly for
its flight. Only the view lag is missing.

### The combat lab

`npm run lab:combat` (lab/sim/combat.ts, lab/sim/duel.ts) runs the real `GameServer` and two real `OnlineGame` clients over the
offline lab's links: deterministic, about a second per trial. Every shot is followed from the press to its outcome, on three
screens at once:

- **server**: the authoritative outcome;
- **shooter saw**: the shooter's own screen drew the shot touching the drawn target (for beams, the beam drawn through the drawn
  target at the press);
- **target saw**: the target's screen drew the enemy shot touching its own drawn ship.

`controlled` runs scripted trials with known geometry: the shooter sits 400 px below a target row and aims by its own screen,
leading the drawn target by its drawn velocity; the target holds still, crosses at full speed, crosses boosted (750 px/s, faster
than a shot), jukes (reverses at random) or weaves. `duels` runs two closed-loop duellists that aim and dodge by their own screens
(lab/web/duellist.ts), in an empty arena, with the links swapped on every other run so the bots' own differences cancel.

Conditions (one way, each direction): lan 2 ms; broadband 20 ± 3 ms; far 70 ± 8 ms (about a 140 ms round trip); distant 130 ±
15 ms; jitter 40 ± 40 ms; hiccups (0.1-0.45 s upload holds). `shooter-far` means the shooter alone is far and the target on
broadband, and so on.

### Without compensation (the baseline)

Controlled, 24 trials per cell, seeds 1-4. Moving targets (cross, juke, weave):

| condition | view lag | shots: server hit % | shooter saw % | seen but missed % | crossing at full speed: server hit % | missed by |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| lan | 148 ms | 1 | 36 | 100 | 0 | 12 px |
| broadband | 182 ms | 0 | 35 | 100 | 0 | 21 px |
| far | 279 ms | 0 | 36 | 100 | 0 | 47 px |
| shooter-far | 279 ms | 0 | 38 | 100 | 0 | 47 px |
| target-far | 182 ms | 1 | 35 | 100 | 0 | 21 px |
| shooter-distant | 407 ms | 1 | 36 | 96 | 0 | 80 px |
| target-distant | 182 ms | 14 | 21 | 100 | 38 | - |
| jitter | 233 ms | 11 | 15 | 100 | 33 | - |
| target-hiccups | 182 ms | 13 | 24 | 82 | 13 | - |
| shooter-hiccups | 241 ms | 0 | 26 | 100 | 0 | - |

"Missed by" is how far beyond contact the shot passed the target on the server. A still target is hit 100 % on every condition. A
boosted crossing (750 px/s, faster than a shot) is not hit on screen either; jukes and weaves are mostly dodged on screen too. The
hits in the target-distant and jitter rows come from the target's irregular motion on the server, not from aim. Beams, fired when
the shooter's screen showed the beam's line through the target: 9 % (lan), 11 % (broadband), 35 % (far) counted, misses of 19 to 83
px on a crossing and 78 to 199 px on a boosted one.

Duels, 90 s each, seeds 1-4, both link directions:

| condition | accuracy P1 / P2 | hits /min P1 / P2 | seen hits that missed P1 / P2 |
| --- | --- | --- | --- |
| lan | 4 % / 4 % | 2.9 / 2.9 | 92 % / 92 % |
| broadband | 6 % / 6 % | 3.8 / 3.8 | 88 % / 88 % |
| far | 11 % / 11 % | 7.2 / 7.2 | 62 % / 62 % |
| P1 far, P2 broadband | 4 % / 12 % | 3.0 / 7.8 | 90 % / 64 % |
| P1 distant, P2 broadband | 4 % / 15 % | 2.4 / 9.2 | 93 % / 33 % |
| jitter | 8 % / 8 % | 4.8 / 4.8 | 75 % / 75 % |
| P1 upload hiccups | 5 % / 10 % | 3.3 / 5.8 | 87 % / 69 % |

The magnitude is clear: the problem is not a matter of edge cases or bad links. On a LAN, nine in ten hits a player sees do not
count, and the more lag a player has relative to their opponent, the less they hit. (Symmetric far play hits more than broadband
because the dodging bots see the incoming shots later too.)

### Options considered

- **Shorter interpolation delay.** It is most of the view lag on good links, but it is what keeps remote ships smooth through
  jitter and loss ([multiplayer-interpolation.md](multiplayer-interpolation.md)); halving it would still leave 100 ms and more.
  Not changed.
- **Extrapolating other ships to the present** (draw them where the server has them now). Ships turn and reverse at will; the
  interpolation lab measured the error of extrapolated ships at 50-150 px on manoeuvres. It would trade wrong hits for wrong
  positions. Not done.
- **Client-side hit detection** (the shooter's client decides). Trivially cheatable. Not done.
- **Server-side rewind (historical reconstruction), bounded.** The server keeps a short history of ship positions and judges each
  shot and beam against where its targets were at the tick the shooter's screen showed. Chosen; variants below.

### What was built

The client reports, with each batch of inputs, the render tick it was showing when it sampled the batch's first command (`v` on the
`in` message, src/net/client/onlineGame.ts). The room converts it to a view lag for each command (src/net/server/room.ts). The
simulation (src/core/game.ts, `ShipRewind`) keeps the ships' positions for the last cap + 2 ticks and tags each new shot and beam
with its shooter's view lag, capped. Shot-on-ship and beam-on-ship tests use the target's position that many ticks ago,
interpolated between ticks. Only ships are rewound: asteroids, UFOs and pickups are judged where they are. A rewind never crosses a
respawn or a revive (each ship's life is counted; a ship in another life is judged where it is now). The lag of a catch-up
command is one tick more than the command it is played with. Only versus rooms; co-op has no ship targets.

The view tick is never trusted beyond the cap: a client that claims it is looking at tick 0 gets exactly the cap. A client that
reports nothing (an older one) gets no rewind. The view tick is validated like the rest of the message (finite, 0 to `MAX_SEQ`).

Variants (src/net/server/compensation.ts, `parseCompensation`): `none`; `rewind:<cap ms>` (shots for their whole flight, and
beams); `laser:<cap ms>` (beams only); `fade:<cap ms>:<fade ms>` (shots rewound only while young, fading to nothing over the fade
time, as a way to limit what a long shot can be judged against).

### Choosing the cap

Controlled, moving targets, server hit % / seen but missed % (shots):

| condition (view lag) | none | rewind:150 | rewind:200 | **rewind:250** | rewind:300 |
| --- | --- | --- | --- | --- | --- |
| lan (148 ms) | 1 / 100 | 36 / 0 | 36 / 0 | **36 / 0** | 36 / 0 |
| broadband (182 ms) | 0 / 100 | 35 / 0 | 35 / 0 | **35 / 0** | 35 / 0 |
| far (279 ms) | 0 / 100 | 3 / 96 | 36 / 4 | **36 / 0** | 36 / 0 |
| shooter-far (279 ms) | 0 / 100 | 1 / 96 | 36 / 4 | **38 / 0** | 36 / 4 |
| target-far (182 ms) | 1 / 100 | 35 / 0 | 35 / 0 | **35 / 0** | 35 / 0 |
| shooter-distant (407 ms) | 1 / 96 | 1 / 100 | 0 / 100 | **1 / 96** | 28 / 23 |
| jitter (233 ms) | 11 / 100 | 24 / 18 | 18 / 9 | **15 / 0** | 15 / 0 |
| target-hiccups (182 ms) | 13 / 82 | 24 / 0 | 24 / 0 | **24 / 0** | 24 / 0 |
| shooter-hiccups (241 ms) | 0 / 100 | 31 / 5 | 31 / 0 | **32 / 5** | 33 / 5 |

Beams, server hit % (the shooter's screen showed every one through the target):

| condition | none | rewind:150 | rewind:200 | **rewind:250** | rewind:300 |
| --- | ---: | ---: | ---: | ---: | ---: |
| lan | 9 | 100 | 100 | **100** | 100 |
| broadband | 11 | 84 | 100 | **100** | 100 |
| far | 35 | 8 | 30 | **100** | 100 |
| shooter-far | 38 | 9 | 33 | **98** | 100 |
| shooter-distant | 38 | 32 | 10 | **8** | 7 |
| jitter | 13 | 38 | 91 | **100** | 100 |
| shooter-hiccups | 14 | 63 | 77 | **85** | 92 |

What the target pays: at the moment a shot hits, how far its target's own screen drew it from the ship (beyond contact, mean of
hits), and how far back the server judged the target:

| condition | none | rewind:150 | rewind:250 | rewind:300 |
| --- | --- | --- | --- | --- |
| lan | 51 px | 59 px (45 px back) | 59 px (45 px back) | 59 px |
| broadband | - (no hits) | 76 px (45 back) | 76 px (55 back) | 76 px |
| far | - | 50 px | 116 px (73 back) | 116 px (82 back) |
| shooter-far | - | 53 px | 92 px (75 back) | 95 px (84 back) |

Duels, accuracy P1 / P2 and seen hits that missed P1 / P2:

| condition | none | rewind:150 | rewind:200 | **rewind:250** | rewind:300 |
| --- | --- | --- | --- | --- | --- |
| lan | 4/4 %, 92/92 % | 13/13, 2/2 | 13/13, 2/2 | **13/13, 2/2** | 13/13, 2/2 |
| broadband | 6/6, 88/88 | 15/15, 18/18 | 17/17, 0/0 | **17/17, 0/0** | 17/17, 0/0 |
| far | 11/11, 62/62 | 15/15, 17/17 | 15/15, 12/12 | **16/16, 3/3** | 16/16, 5/5 |
| P1 far | 4/12, 90/64 | 13/15, 36/12 | 15/17, 11/1 | **15/16, 7/2** | 15/17, 3/4 |
| P1 distant | 4/15, 93/33 | 11/15, 53/1 | 13/15, 39/4 | **14/14, 29/4** | 15/14, 21/4 |
| jitter | 8/8, 75/75 | 16/16, 10/10 | 15/15, 8/8 | **16/16, 3/3** | 16/16, 6/6 |
| P1 upload hiccups | 5/10, 87/69 | 15/15, 21/4 | 16/16, 2/1 | **16/16, 2/1** | 16/17, 4/0 |

**250 ms** is the smallest cap that covers the whole view lag of a 140 ms round trip, for shots and beams; below it, a far player's
beams agree no better than without compensation, because the target is judged at a point it was at neither on the server nor on
the shooter's screen. Above it, the gain is for players past the cap (the distant row) and the cost to every target grows with the
cap. Fading (fade:250:400) was tried and dropped: at duel range a shot takes about 0.6 s to arrive, so by then its rewind has faded
to nothing and it behaves as `none`.

**Asymmetry**: with compensation the far player and the near one hit equally often (15 % / 16 %); without it, the near player hit
2.6 times as often. The distant player (130 ms each way) is brought level (14 % / 14 %) but not ahead: beyond the cap they lead by
the rest of their lag. No configuration gave the higher-latency player the better figures.

The default is `rewind:250` (`DEFAULT_LAG_COMPENSATION`). `MP_LAG_COMP=none` (or any other variant) on the production server, and
`--compensation` or the `compensate` command in the lab, change it.

### Live, in the packet lab

Packet lab, 2026-12-19: real netem impairment in the WSL namespace, players connected straight to the game server (direct
mode), the `fresh` outbound policy, `bounded` prediction and `hybrid` interpolation unchanged. Tour `combat-fairness`: four
browser pages flown by the duellist in an empty arena (each attacks the nearest ship), 45 s steps with 4 s settling, each
connection played without and then with compensation in the same run. All eight steps clean (no host or browser stalls). Shot by
shot: each page reports the ids of its projectiles it drew touching another, unprotected ship; the server reports the ids of the
projectiles that hit; the recorder matches them.

| step | accuracy (hits / shots) | seen hits the server did not count | counted hits the shooter never saw |
| --- | --- | --- | --- |
| Broadband (20 ± 3 ms), none | 9 % (14 / 162) | 59 % of 17 | 50 % of 14 |
| Broadband, compensated | 18 % (32 / 177) | **4 %** of 29 | 13 % of 32 |
| Busy Wi-Fi (12 ± 15 ms, 1 % loss in bursts), none | 8 % (11 / 137) | 82 % of 39 | 36 % of 11 |
| Busy Wi-Fi, compensated | 24 % (40 / 166) | **0 %** of 36 | 10 % of 40 |
| P1 far (70 ± 8 ms), others broadband, none | 12 % (18 / 155) | 78 % of 27 (P1: 86 % of 7) | 72 % of 18 |
| P1 far, compensated | 21 % (35 / 163) | **9 %** of 33 (P1: 20 % of 10) | 14 % of 35 |
| P1 distant (130 ± 15 ms), none | 15 % (25 / 168) | 71 % of 41 (P1: 90 % of 10) | 52 % of 25 |
| P1 distant, compensated | 18 % (30 / 165) | 13 % of 31 (P1: **50 %** of 8) | 10 % of 30 |

The live figures agree with the offline lab: without compensation most hits a player sees do not count, even on broadband; with it
almost all do, up to a 140 ms round trip, and the player beyond the cap (P1 distant, 250 ms round trip) is helped only as far as
the cap. Live baselines are lower than the offline duels' (59 % against 88 % on broadband) because four ships in a melee fire
at closer range, where the view lag is a smaller share of the miss. The counts are small (tens of hits per step, one run), so read
the differences, not the decimals. Report: `lab/results/<time>-combat-fairness-bounded-catchup-hybrid-fresh` (gitignored).

## Trade-offs and remaining limits

- **The target's view.** A rewound hit lands on a target whose own screen shows the shot passing further away: on broadband about
  76 px from the ship at the moment of the hit (51 px without compensation, where such hits were rare), at 140 ms round trips
  about 116 px. Hit after dodging behind something, or "around a corner", is the visible form; in an empty arena with no cover it
  shows as a shot that seemed to pass close. Bounded by the cap: never more than 250 ms of the target's motion (75 px at full speed,
  187 px boosted).
- **Being hit by what your screen did not show touching you was already the rule** (93-99 % of hits taken, with and without
  compensation): your own ship is drawn ahead of the server, enemy shots behind it. That is the price of predicting your own ship
  and is not addressed here. Drawing enemy shots ahead (extrapolating them to the predicted time) would close most of it for
  straight shots; it is a rendering change for another day.
- **Players beyond the cap** (view lag over 250 ms: about a 140 ms round trip, or a jittery or hiccupping link) get 250 ms and
  lead by the rest. For beams on reversing targets, a partial rewind can do worse than none (8 % against 38 % on the distant row,
  where none happened to catch reversals); on crossings both are 0 %.
- **A client can report a view tick older than its real one**, up to the cap, and so be judged against older target positions than
  it saw. The gain is bounded by the cap and the target's speed (at most 75 px of a crossing ship), and it only helps against
  targets that moved predictably. A server-side plausibility bound (for example, view lag no more than the measured round trip plus
  the interpolation delay) would tighten it; not done, because the server's round-trip estimate is itself coarse under jitter.
- **The cost**: a few kB of history per room and one extra position lookup per shot-ship pair per tick; nothing in co-op or local
  play, and nothing at all when compensation is off.
- **Bots, not people.** The duellists aim perfectly by their own screens and fire only when aimed; people lead less precisely, which
  makes the network's error a smaller share of their misses, but the error itself is the same.

## How to repeat this

```bash
npm run lab:residual                                   # boost, skips and geometry (seeds 1-5); or -- boost --seeds 1-3
npm run lab:combat -- controlled --trials 24 --seeds 1-4 --compensation none,rewind:150,rewind:200,rewind:250,rewind:300
npm run lab:combat -- duels --seconds 90 --seeds 1-4 --compensation none,rewind:250
npm run lab:combat -- controlled --conditions far --paths cross --weapons laser --compensation none,rewind:250
wsl.exe -e bash lab/packet/run.sh --run-tours combat-fairness      # from phaser-asteroids, after npm run lab:build
```

Reports go to lab/results/<time>-combat-controlled and -combat-duels (report.md, report.json).

Tests: multiplayer/tests/lagCompensation.test.ts (a rewound shot or beam has exactly the outcome of one fired at the target as the
shooter saw it; without compensation those shots all miss; the cap holds against a long lag and a forged view; no rewind across a
respawn; versus only; on by default; settings and protocol validation), multiplayer/tests/fairness.test.ts (boost under every
delivery schedule), lab/tests (the `compensate` command, the tour, the recorder's combat counts).
