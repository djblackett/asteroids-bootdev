# Local prediction under bad connections

How your own ship is predicted, corrected and drawn when the connection misbehaves, and why. Measured with the
[network laboratory](multiplayer-lab.md), offline and in the browser. How other players and the world are drawn is in
[multiplayer-interpolation.md](multiplayer-interpolation.md).

## What was wrong

The stall fix ([multiplayer-recovery.md](multiplayer-recovery.md)) kept players in their seat through a stall, which exposed two
faults in prediction: a correction of up to about 600 px when a stall ended, and a ship that jumped about during an upload stall.
Both come from the client not knowing what the server did with its commands.

1. **Discarded commands looked applied.** When more than 6 commands were waiting, the server kept the newest 2 and moved `ack`
   past the rest. The client took `ack` to mean "applied", dropped those commands from its replay, and started again from a server
   ship that had never made those moves. After a 2 s upload stall that is 2 s of flying, undone in one frame: the ~600 px.
2. **The client could not see that the server was waiting.** Without commands, the server repeated the last one for 15 ticks
   and then stood the ship still, but snapshots did not say so. During an upload stall, every fresh snapshot (with `ack`
   unchanged) restarted the prediction from a ship standing still and replayed everything since: a correction 30 times a second.
3. **The replay window slid.** Only the last 120 unacknowledged commands were kept. Past 2 s, each snapshot replayed a different
   2 s from the same starting point, so the ship jumped about while the player steered.
4. **Smoothing hid small errors and showed big ones raw.** Corrections under 60 px were blended, anything larger was drawn at once,
   rotation was never blended, and a respawn was counted as a correction.
5. **New shots were drawn ahead by every unacknowledged tick**, seconds ahead during a stall.

A download stall is a different problem. The server keeps getting commands and acting on them, the client sees nothing, and on
return the client's prediction was right but drawn from stale state; the old smoothing then showed the gap raw.

## What changed

### The server tells the client what it did

- Snapshots carry `idle`: how many ticks in a row the server has had no command from this player. `ack` still means the last
  command applied **or discarded**.
- Rooms have an **input policy** for late commands, sent in the room info:
  - `catchup` (new, the default). A ship with no command waits (no input, so it holds still, as ships have no inertia) and its
    player is owed the tick, up to 24. When the commands arrive, the ship takes two in a tick until the debt is repaid, provided
    more than 2 are waiting, so a hiccup costs a short pause and then a short hurry, and the path is the one commanded. A queue
    longer than 6 + the debt is a stall's backlog: it is trimmed to the newest 2 as before, and the debt is forgotten.
  - `trim` (the old behaviour). The last command is repeated for 15 ticks, then the ship stops; more than 6 waiting are trimmed.
- Nobody can move faster or act more often with `catchup` ([audit](#fairness-and-timing)): debt only comes from ticks on which the
  server had nothing and the ship was in play, a ship is never given more commands than its player sent, a flood with no debt is
  trimmed, and everything timed follows the world's clock rather than the commands'. Presses in a trimmed backlog are handled as before (a late tap
  still fires; a stall's old presses are not acted out).

### The client knows when it cannot predict

The predictor is in one of three modes:

| Mode | When | The ship is drawn | Controls |
| --- | --- | --- | --- |
| `live` | normally | from the controls, at once | sent |
| `starved` | snapshots arrive, but the server has gone without this client's commands for longer than it will make up (`idle` beyond 6 + the debt it can repay, among commands sent before any silence), or more than 180 ticks are unacknowledged | doing what the server is doing with it (waiting) | still sent, so the newest act as soon as the link recovers |
| `blind` | no snapshot for 300 ms, or 1.5 × the link's recent 90th-percentile gap, up to 600 ms | waiting | held: nothing is sent, so the server's ship waits too |

The modes follow the direction that failed: an upload stall makes the client `starved` (it sees the server, the server does not
hear it), a download stall makes it `blind`, and both together make it `blind`. When it ends, the client resumes `live` at the next
snapshot that shows its commands landing again, with no resynchronisation step of its own. In `blind` mode, sending nothing
keeps the server's backlog small enough to be caught up rather than discarded, so the client and server agree on the return.

While the mode is not `live`, an amber ring with a gap pulses around your ship and a line at the top says what is wrong:

- `CONNECTION UNSTABLE · YOUR CONTROLS ARE NOT REACHING THE SERVER`
- `CONNECTION UNSTABLE · NO UPDATES FROM THE SERVER · CONTROLS PAUSED`

It stays 600 ms after the link recovers, so a flicker does not strobe.

### Correction and drawing are separate

The simulated ship (`Predictor.state`) is corrected at once on every snapshot. Only the drawn ship (`drawn()`) blends: corrections
up to 120 px and 90° fade at no more than 480 px/s (a quarter second for the largest), rotation included; anything larger is drawn
at once. A respawn or a hit is drawn at once and not counted as a correction. Smoothing reads the simulation and never writes it,
so it cannot change a collision, a shot or a score: `multiplayer/tests/prediction.test.ts` checks that the commands sent and the
server's result are identical with and without it. New shots are drawn ahead by the ticks the server has still to apply, not by
every unacknowledged tick.

## Strategies kept for comparison

| Strategy | Believes `idle` | Holds when snapshots stop | Sends while held | Smoothing | Horizon |
| --- | --- | --- | --- | --- | --- |
| `legacy` (the original) | no | no | | 60 px, exponential | sliding 120 |
| **`bounded`** (default) | yes | after 300–600 ms | nothing | capped, 120 px | 180, then `starved` |
| `neutral` | yes | after 300–600 ms | neutral commands | capped | 180 |
| `expiry` | yes | no | | capped | 180 |
| `smoothed` | no | no | | capped | sliding 120 |

Switch them at run time: `predict <target> <strategy>` and `inputs catchup|trim` in the lab, `--prediction` and `--input-policy`
on `lab:tour`, and `?prediction=<strategy>` on the game's own URL.

## Results

### Offline: before and after

`npm run lab:sim`, seeds 1 to 5, about 40 s measured per run, player 1 the one disturbed. Re-measured on 2026-12-17 after the
timers were put on the world's clock ([fairness](#fairness-and-timing)); the 2026-12-16 figures differ in the cells noted below.
Each cell is the mean over the five seeds, except the two **max** columns: those are the largest value in any run, with the
mean of each run's own largest in brackets (the two are different figures, see [measured and estimated worst
cases](#measured-and-estimated-worst-cases)). **Screen error** is where your ship was drawn after command *N* against where the server put it when it applied or
discarded *N*: what you were shown that was not so. Corrections exclude hits and respawns; snaps are corrections drawn at once.
Recovery is the time from the link's return to steady, live control.

| Scenario | | corrections /min | correction max px: largest (mean of runs) | snaps | screen err p95 px | screen err max px: largest (mean of runs) | live % | recovery ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| healthy, 20±3 ms; far, 70±8 ms; bad download, 250±120 ms | both | 0 | 0 | 0 | 0 | 0 | 100 | |
| jitter, 40±40 ms | before | 109 | 63 (37) | 0.2 | 14.2 | 63 (52) | 100.0 |  |
|  | after | 7 | 15 (9) | 0.0 | 0.0 | 15 (9) | 100.0 |  |
| bad upload, 250±120 ms | before | 879 | 136 (101) | 7.0 | 76.4 | 290 (174) | 100.0 |  |
|  | after | 32 | 15 | 0.0 | 0.0 | 23 (15) | 100.0 |  |
| upload hiccups of 0.2 to 0.45 s, every 4 s | before | 93 | 119 (110) | 4.0 | 43.8 | 200 (162) | 100.0 | 189 |
|  | after | 6 | 66 (21) | 0.0 | 0.0 | 37 (20) | 100.0 | 19 |
| upload stalls of 0.5, 2 and 6 s | before | 183 | 433 (269) | 14.6 | 151.4 | 533 (319) | 100.0 | 89 |
|  | after | 7 | 168 (114) | 0.6 | 4.4 | 168 (114) | 83.4 | 133 |
| download stalls of 0.5, 2 and 6 s | before | 42 | 291 (120) | 3.2 | 0.0 | 29 (12) | 100.0 | 95 |
|  | after | 0 | 0 | 0.0 | 0.0 | 0 | 81.7 | 5 |
| two-way stalls of 0.5, 2 and 5 s | before | 53 | 451 (240) | 6.2 | 175.3 | 401 (316) | 100.0 | 215 |
|  | after | 0 | 0 | 0.0 | 0.0 | 0 | 83.3 | 5 |
| download 1 s, then upload 2 s and 4 s | before | 90 | 424 (232) | 4.4 | 118.4 | 453 (288) | 100.0 | 83 |
|  | after | 6 | 169 (89) | 0.2 | 2.2 | 169 (102) | 85.7 | 145 |
| versus, shooting: two-way 2 s, upload 3 s, download 3 s, everyone 2 s | before | 65 | 298 (216) | 10.6 | 58.5 | 344 (165) | 100.0 | 155 |
|  | after | 3 | 171 (86) | 0.2 | 0.0 | 67 (34) | 80.3 | 68 |

Before is `legacy` prediction on a `trim` server; after is `bounded` on `catchup`. On a healthy link nothing changes: no
correction either way, and the controls answer in the same frame. Hits taken by the disturbed player in the versus scenario
(seeds 1 to 10, 44 s): `legacy`/`trim` 9.7, `bounded`/`catchup` 10.2 (9.2 before the timers moved to the world's clock), each
ranging from 6 or 7 to 13 between seeds, so the difference is not distinguishable from the seeds' own spread. The single largest
correction left is the start of an upload stall, discussed below.

What the timer change cost, against the 2026-12-16 figures: upload hiccups went from 0 corrections to 6 a minute (largest 66 px,
none drawn as a snap), upload stalls' screen error p95 from 2.4 to 4.4 px, and the versus screen error max from 25 to 67 px (mean
34); what it gained: two-way stalls from 5 corrections a minute to 0. The hiccup cost has one known cause, tested in
`prediction.test.ts`: the server's boost now ends on the world's clock and the client's replay counts commands, so while a hiccup
is made up (two commands a tick) they can disagree about when a boost ends, by half the hiccup in ticks at most.

### Offline: which part does what

The same runs, for the parts on their own (screen error p95 px / snaps a run):

| Client / server | upload stalls | two-way stalls | versus | bad upload | download stalls |
| --- | ---: | ---: | ---: | ---: | ---: |
| `legacy` / `trim` (before) | 151.4 / 14.6 | 175.3 / 6.2 | 58.5 / 10.6 | 76.4 / 7 | 0 / 3.2 |
| `smoothed` / `trim`: smoothing alone | 238.2 / 9 | 188.2 / 2.8 | 97 / 2.6 | 90.5 / 0.6 | 0 / 1.8 |
| `legacy` / `catchup`: server alone | 152.9 / 10.6 | 120.7 / 1.8 | 58.8 / 6.6 | 0.6 / 0 | 0 / 9.6 |
| `bounded` / `trim`: client alone | 0.4 / 0.2 | 0.1 / 0.6 | 0 / 0.2 | 95.1 / 4.6 | 0 / 0.6 |
| `expiry` / `catchup`: no hold when snapshots stop | 4.4 / 0.6 | 152.2 / 1.4 | 38.5 / 1.4 | 0 / 0 | 0 / 2.2 |
| `neutral` / `catchup`: neutral commands while held | 4.4 / 0.6 | 65.5 / 0 | 23 / 0.2 | 0 / 0 | 0 / 0.4 |
| **`bounded` / `catchup`** (after) | 4.4 / 0.6 | 0 / 0 | 0 / 0.2 | 0 / 0 | 0 / 0 |

- **Smoothing alone hides, it does not fix.** It halves the snaps and makes the screen error worse: the ship is drawn somewhere
  wrong for longer. That is why smoothing is capped at 120 px and a quarter of a second.
- **The server policy alone** cures a bad upload and jitter (commands that arrive late are no longer thrown away) but not stalls,
  where a backlog is still discarded and the client still does not know.
- **The client alone** cures stalls but, against a `trim` server, makes a bad upload worse (larger and more frequent snaps):
  `trim` discards late commands after only 6, so the client keeps switching between conceding and predicting.
- **Holding the controls when snapshots stop** is what makes a two-way stall come back clean; without it the client goes on flying
  a ship the server has stopped.
- **Sending nothing while held, rather than neutral commands,** keeps the server's backlog small enough to be caught up instead of
  discarded, so the return needs no correction.

Only the combination is good everywhere. The "pred err" figure of the browser lab (prediction after command *N* against the server
after *N*) is 0 throughout offline: it only compares commands the server applied, where movement is deterministic, so it cannot see
discarded ones. Screen error was added for that reason.

### Live: the browser lab

**These runs are from 2026-12-16, before the timers moved to the world's clock.** The change does not touch the live client's
prediction, but the figures were not re-measured in the browser (a full prediction/combat/normal comparison is about 8 minutes a
variant plus reruns for disturbed steps); the offline tables above were, and they are the current numbers.

`npm run lab:tour -- prediction|combat|normal --prediction … --input-policy …`, 2026-12-16, four runs of `legacy`/`trim` and three
of `bounded`/`catchup`, alternated, headless, on one Windows machine. Only steps not marked DISTURBED are used; the figure after
each pair is how many clean runs there were. Figures are for the disturbed player (all four where everyone is), mean per run:
corrections a minute, largest correction px, snaps, own-ship jumps a minute, and how long the controls were held.

| Step | before: corr /min, max px, snaps, jumps /min | after: corr /min, max px, snaps, jumps /min | after: held %, longest ms | clean runs |
| --- | --- | --- | --- | --- |
| broadband, nothing wrong | 84, 40, 0.4, 2.1 | 1.2, 8, 0, 0 | 0 | 3 / 1 |
| upload stalled 2 s | 101, 116, 0.7, 2.5 | 9.4, 68, 0, 0 | 9, 1479 | 3 / 2 |
| upload stalled 6 s | 307, 78, 4.7, 13 | 8.2, 62, 0, 0 | 25, 5474 | 3 / 2 |
| download stalled 2 s | 68, 33, 0.3, 1.3 | 0, 0, 0, 0 | 11, 1726 | 3 / 3 |
| download stalled 6 s | 194, 276, 11, 2.7 | 0, 0, 0, 0 | 26, 5706 | 1 / 3 |
| both ways 2 s | 96, 44, 2.0, 3.8 | 0, 0, 0, 0 | 11, 1726 | 2 / 2 |
| both ways 5 s | 60, 228, 5.0, 9.0 | 1.0, 3, 0, 0 | 24, 4724 | 1 / 3 |
| bad upload, 250±120 ms | 883, 92, 6.0, 14 | 16, 11, 0, 0 | 0 | 1 / 2 |
| uneven delay, 40±40 ms | 266, 56, 1.5, 7.5 | 0, 0, 0, 0 | 0 | 2 / 1 |
| everyone stalled 2 s | 96, 246, 2.9, 8.9 | 0, 0, 0, 0 | 11, 1739 | 2 / 1 |
| versus, nothing wrong | 39, 44, 0.1, 0.5 | 0, 0, 0, 0 | 0 | 2 / 2 |
| versus, stalled 5 s under fire | 74, 213, 4.0, 1.8 | 0, 0, 0, 0 | 21, 4732 | 3 / 3 |
| versus, connection cut 3 s | 16, 23, 0.2, 5.2 | 0, 0, 0, 6.0 | 0 | 4 / 3 |
| clean loopback | 21, 48, 0.1, 0.3 | 0, 0, 0, 0 | 0 | 2 / 1 |
| far server | 17, 29, 0, 0 | 1.5, 5, 0, 0 | 0 | 4 / 3 |
| mixed room | 32, 26, 0, 0 | 2.7, 10, 0, 0 | 0 | 1 / 1 |

A cut closes the connection, so the client resumes on a new one and starts its prediction afresh; the own-ship jumps in that row
are the resume, about the same either way. Three earlier `bounded` runs, made before the fault described below was fixed, are left
out.

Two steps were disturbed in every run, mildly (the lab froze for 100 to 400 ms, the server kept 59.4 to 60 Hz), and agree across
runs, so they are given here apart: with **everyone stalled 5 s under fire**, before snapped 4 or 5 times a run by up to 559 px
(the original ~600 px fault); after, no snap in three runs, the largest correction 16 px. A **10 s stall** reconnects at the 8 s
silence limit either way and resumes the seat; after holds the controls for it (about 9.8 s) and needs no correction.

The live lab shows something the offline one cannot: **on a healthy link the old pair corrected 17 to 84 times a minute**. A
browser's ticks are not exactly 60 Hz, so commands arrive in uneven pairs; the `trim` server repeated or skipped ticks, and each
time the prediction was corrected by a few tens of px. With `catchup` the server waits a tick and makes it up, and that is gone.

The live runs also found a fault the offline lab had missed, fixed before the figures above: after any silent spell, the client
stopped believing `idle`, so a later upload stall was only noticed at the 3 s horizon. A frozen page is enough to cause a silent
spell. The offline `down-then-up` scenario and a unit test now cover it.

## Trade-offs

- **The controls are held while the link is down.** For as long as a stall lasts (`held %` above), the ship waits and the ring
  is shown, instead of flying on. What the old client showed in that time was fiction, undone when the link came back (screen
  error p95 151 to 175 px offline). Holding is the honest version; on a healthy link nothing is ever held.
- **An upload stall longer than about half a second still ends its first half second with one correction.** The client cannot
  know at once that its commands are stuck: it learns it from `idle`, and only concedes once more are stuck than the server will
  make up (6 + 24). What it showed until then is undone in one step, drawn at once when over 120 px. The ring appears at that
  moment, so it is explained. How large that step is: [measured and estimated worst cases](#measured-and-estimated-worst-cases).
- **The debt cap (24 ticks, 0.4 s) sets where that line falls.** Measured offline after the fixes, seeds 1 to 5 (max px: the largest in any run, then the mean of each run's largest):

  | Cap | upload hiccups 0.2–0.45 s: corr /min, max px, live % | upload stalls 0.5–6 s: max px, snaps | versus: screen err max px |
  | --- | --- | --- | --- |
  | 12 | 17, 209 (122), 99.3 | 112 (97), 0.0 | 77 (48) |
  | 18 | 7, 273 (128), 100.0 | 138 (116), 0.6 | 67 (34) |
  | **24** | **6, 66 (21), 100.0** | **168 (114), 0.6** | **67 (34)** |
  | 36 | 7, 15 (12), 100.0 | 187 (121), 0.8 | 67 (41) |

  A smaller cap concedes sooner, so the onset correction of a long stall is smaller, but short hiccups (far more common, on Wi-Fi
  for one) are then discarded and corrected instead of made up (cap 12: 17 corrections a minute, largest 209 px). At 24, hiccups
  under half a second cost 6 corrections a minute, none over 66 px. A cap of 36 would do slightly better on hiccups (15 px) and
  worse at a stall's onset (187 px), and every cap's figures are one scenario's seeds; 24 was kept, and the estimated worst case
  below moves with it.
- **Others see a late player's ship wait, then hurry.** While its commands are late it stands still; when they arrive it moves at
  up to double speed for up to 0.4 s, along exactly the path its player flew. Under `trim` it went on with its last command for a
  quarter second, then stopped, then (after a stall) jumped.
- **Timers follow the world, movement follows the commands.** A late ship's power-ups, boost, cooldowns and respawn protection run
  down at the same pace as anyone's, whatever its link does, and its commands are played a little late. The first version of
  `catchup` ran the timers on the ship's own updates, which it gets two of in a catching-up tick, and that was exploitable (see
  below). Under `trim` the time was lost differently: to a repeated or discarded command.
- **A lag switch gains nothing, in distance or in rate of fire.** A client that holds its commands back and then sends them gets
  at most two a tick, never more than it sent, and loses anything held for more than 0.5 s. Its ship's movement is bursty to
  others, as on any bad link, and it stands still (and can be hit) while it holds. It cannot move further, shoot, fire the laser
  or boost more often, or keep a power-up longer than a steady client; `multiplayer/tests/fairness.test.ts` tries it.
- **Recovery after an upload stall is a little slower** (offline 133 ms against 89 ms): the client waits for a snapshot that shows
  its commands landing again before it gives the controls back, rather than guessing.
- **Sending nothing while blind, rather than neutral commands,** gave the cleaner return in every scenario (two-way stalls: screen
  error p95 0 against 66 px; versus: 0 against 23 px). The server's ship waits either way; with nothing sent, its backlog is small
  enough to be made up instead of discarded.
- **The client must know the server's policy.** It reads it from the room info and assumes `trim` without it. `bounded` against a
  `trim` server is worse than `legacy` on a bad upload (see above), so the two should be deployed together; as no server is
  deployed yet, there is no old one to stay compatible with.
- **Fixed thresholds.** Blindness starts at 300 ms without snapshots, adapting up to 600 ms on links with uneven gaps; the
  horizon is 180 ticks. Both were chosen in the offline lab and are worth re-checking against real mobile networks, which the lab
  does not have (see [What the lab does not show](multiplayer-recovery.md#what-the-lab-does-not-show)).

## Fairness and timing

The audit question: can late or deliberately delayed commands, or a stall started on purpose, buy movement, shots, damage, boost or
power-up time that on-time commands would not? `multiplayer/tests/fairness.test.ts` answers it with schedules that decide when each
tick's command is sent: on time, a periodic lag switch (keep the last 6, 12, 20 or 24 ticks back, then send them together; every
12 to 72 ticks), and seeded random holds of up to a second; also a flood eight times faster than real time and a ship that is out
of the round. The player's intent is the same in every schedule, so the schedule is the only difference.

### What the audit found

| Question | Finding |
| --- | --- |
| Movement speed and distance | Safe. Commands played are never more than ticks elapsed (debt comes only from ticks with no command), so the path flown by any tick is at most that many commands: tested for every schedule. A flood is trimmed to real time. |
| Collisions | A catching-up ship moves two commands in one tick (10 px, 25 px boosted), and collisions are checked once, at the end of the tick. The smallest contact is a ship and an enemy shot (26 px between centres, 52 px across); a ship moving 25 px cannot step over one, only graze past a contact shorter than the step. Measured since: under one skipped graze a minute at worst, none in versus. See below. |
| Boost distance | **Exploitable until 2026-12-19, now fixed** (a later audit, [multiplayer-combat.md](multiplayer-combat.md)): late commands inside a boost's world window were all flown boosted, so a lag switch timed to the press flew up to 157 px further a boost. Boost travel is now also counted in commands. |
| Cooldowns: shots, laser, boost | **Exploitable in the first version, now fixed.** Cooldowns ran on the ship's own updates, and a catching-up ship gets two a tick, so its cooldowns ran out up to 1.5 times faster than the world's. A lag switch holding about half the time (24 of every 48 ticks, 12 of 24, 20 of 40) shot 56, 62 and 66 times in 15 s against 48 on time: up to +37%; it fired 8 lasers in 6 s against 6, and started 6 boosts in 33 s against 5. After the fix, the same schedules shoot 38 to 46 times (never above 48), fire 5 to 6 lasers and start 5 boosts: at or below on-time delivery, because the ship stands still for the time it holds. |
| Power-up and respawn timers | Ran out early, not late: the same double updates shortened them, up to 0.4 s a hiccup (3.13 s left of a 5 s power-up that should have had 3.5). A disadvantage for a player on a bad link, so a fairness fault of the other kind. Fixed by the same change. |
| Ammunition | Safe. Laser charges are spent per press and cannot be refilled by timing; the 15-charge cap held in every schedule. |
| Damage | No schedule changes who can hit whom: a ship that holds its commands back stands still and can be hit, and its shots obey the world's cooldowns. Damage dealt follows from shots, which are bounded above. The versus scenario's hits against the disturbed player are in the offline results. |
| Debt while out of the round | **Found and fixed.** A ship with no lives left in co-op kept earning debt while waiting for a revive and could spend it (24 ticks, 0.4 s, at double speed) on return. It now earns none. |
| Which clock | Documented below. |

The fix is small and does not touch prediction. The catching-up command is played through the same `updatePlayer`, but with the
ship's clock stopped (`updatePlayer(..., clock = false)`): the ship still turns, moves and presses its keys as the command says, but
cooldowns, boost, power-ups, respawn protection and a bounce's knock-back advance only on the tick's one normal update. A ship that
waits still has its timers run (it is in the world), so nothing is lost or gained by waiting.

### Which timer follows which clock

| Follows | What |
| --- | --- |
| **The world's clock** (server ticks, one per tick whatever the link does) | Shot, laser and boost cooldowns; boost duration; Rapid Fire, Multi-Shot, Chain Lightning and MEGA POWER durations; respawn protection; the knock-back after a wall bounce; exhaust sparks; the round, difficulty, spawns, UFOs, the combo window, slow motion, and the start-of-round cooldown. |
| **The commands the player sent** | Where the ship is and where it points; whether a key was pressed (a fire, laser or boost press is acted on in the tick its command is played); how far each command moves the ship (5 px, or 12.5 px boosted); how many commands a boost flies boosted (also bounded by its world-time window). |

### Intentional differences and their consequences

1. **A late command acts on the world as it is when it is played.** A late fire press is gated by the cooldown as of that tick, and
   a tap that fell in the first command of a catch-up pair is gated by the cooldown one tick earlier than on time. A late player can
   lose a shot to this; they cannot gain one.
2. **Boost is a window of world time, and a budget of the ship's own commands.** Late commands that land inside a boost are flown
   boosted, but no more of them than on time: a boost also carries `travel`, its 3 s counted in commands, and a command flies
   boosted only while both have time left. Until 2026-12-19 it was world time alone, and a lag switch timed to the press (hold the
   upload 0.2-0.4 s after pressing boost) flew 67-157 px further every boost; see
   [multiplayer-combat.md](multiplayer-combat.md), "Boost: an exploit, fixed". Now no schedule flies further boosted than on time,
   and a late player can lose a little of a boost (commands arriving after its world window), never gain.
3. **A shot fired by the first command of a catch-up pair** starts where that command put the ship and moves once with the others, so
   it is one step behind where it would have been on time: late shots fly later, never ahead.
4. **Collisions are checked at the end of each tick.** A ship moving two commands in a tick is not tested between them, so a
   contact shorter than the step (10 px along its path, 25 px boosted) can be skipped while it catches up: a graze, not a hit through
   the middle of anything (the smallest contact is 52 px across). Measured (`npm run lab:residual -- skips`): at most 0.9 skipped
   contacts a minute, in the jitter scenario, all asteroid and power-up grazes; none in versus. Not corrected: a second collision
   pass for catch-up commands would change the simulation for everyone, for less than one graze a minute
   ([multiplayer-combat.md](multiplayer-combat.md)).
5. **While it waits, the ship holds still and is not protected.** No input means no movement, no shots and no boost, but respawn
   protection still runs out and hits still land. The waiting ship is the vulnerable one.

### What a competitive player can still do

Pause deliberately for up to 0.4 s, then play those commands in half the time. They are the commands they chose when they sent
them, played later, and the ship stood in the open meanwhile. Over any stretch it has flown no further (boosted or not), shot no
more and boosted no more often than on-time commands would have. Anything longer than the debt cap is discarded, not made up.
In versus, shots are judged against where their targets were on the shooter's screen, up to 250 ms
([multiplayer-combat.md](multiplayer-combat.md)): a client can claim an older screen than it had, and gains at most that cap.

## Measured and estimated worst cases

Two kinds of "largest correction" appear in this document and in the lab's reports; they are not the same figure.

- **Measured maximum.** The largest correction that happened in a run. In the lab tables (`correction max px`, `snap max px`,
  `screen err max px`, `jump max px`) each cell is the largest value in any run, followed by `(mean N)`, the mean over the runs of
  each run's own largest. It depends on the scenario, the steering and the seeds, and it can never exceed what happened. It is
  evidence of what occurs, not a limit.
- **Estimated worst case.** A figure calculated from the constants for the case with most to concede, whether or not any run
  reached it.

The worst case for an upload stall's onset: the client concedes only when more commands are stuck than the server will make up,
which is `SERVER_MAX_QUEUED_INPUTS + CATCHUP_MAX_DEBT + 1` = 6 + 24 + 1 = **31 commands**. It has flown every one of them and they
are undone in one correction. Flying straight, with no wall, that is 31 x 5 px = **155 px**, plus the commands in flight when it
concedes (**+30 px per 100 ms** of one-way upload delay). Boosting throughout it could be 31 x 12.5 px = **388 px**, plus delay.
Turning or meeting a wall costs the ship distance, so the correction is smaller.

| | Straight, unboosted | Turning (the `weave` path) | Boosted |
| --- | ---: | ---: | ---: |
| Estimated worst case, no delay | 155 px | 155 px | 388 px |
| Measured in the unit test (zero delay link) | 155 px (reached exactly) | 113 to 139 px | 240 px (the ship met a wall) |
| Measured largest, offline lab, `bounded`/`catchup`, all scenarios (seeds 1 to 5) | 171 px (versus); 168 px (upload stalls); 169 px (download, then upload) | | |
| Measured, live browser lab (2026-12-16, mean over clean runs of each run's largest) | 62 to 68 px for upload stalls | | |

`multiplayer/tests/prediction.test.ts` ("the largest correction an upload stall can cost") keeps the estimate and the measurement
honest against each other: straight flight reaches the estimate and does not pass it, turning stays under it, and a boosted
stall exceeds the unboosted estimate and stays under the boosted one. If the debt cap or the queue limit changes, the estimate
changes with them, and so does the table above.

## How to repeat this

```bash
npm run lab:sim                                                    # offline: every scenario, standard variants, seeds 1-5
npm run lab:sim -- --scenarios stalls --variants legacy/trim,bounded/catchup --seeds 1-10
npm run lab:tour -- prediction --prediction legacy --input-policy trim     # live, about 4 min with start-up
npm run lab:tour -- prediction --prediction bounded --input-policy catchup
node dist-lab/node/main.js --compare lab/results/<before>/report.json lab/results/<after>/report.json
```

Residual catch-up effects and combat: `npm run lab:residual`, `npm run lab:combat` ([multiplayer-combat.md](multiplayer-combat.md)).

Tests: `multiplayer/tests/prediction.test.ts` (server policies, modes through each kind of stall, smoothing, the worst-case
onset), `multiplayer/tests/fairness.test.ts` (late and adversarial delivery against on-time commands: movement, shots, lasers,
boosts, power-up and respawn timers, debt, queue limits, floods) and `lab/tests/sim.test.ts` (the offline lab is deterministic and
keeps the recommended strategy ahead in the stall scenarios).
