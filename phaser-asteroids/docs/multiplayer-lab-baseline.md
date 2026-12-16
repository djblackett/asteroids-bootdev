# Multiplayer baseline, 2026-12-16

What the netcode at commit `d5c79bd` does under each tour, before any change to its synchronization. The full figures are in
[`lab/baseline/`](../lab/baseline/), one file per tour. The stall disconnect described below has since been fixed: see
[multiplayer-recovery.md](multiplayer-recovery.md). For what the columns mean, see
[multiplayer-lab.md](multiplayer-lab.md#reports-and-what-the-figures-mean).

To compare a later run against it:

```bash
npm run lab:tour -- degraded
node dist-lab/node/main.js --compare lab/baseline/degraded.json lab/results/<run>/report.json
```

## How it was measured

Windows 11, GTX 1660 Ti, headless Chrome 159, Node 26, four clients in a 1600×900 split view, co-op, lives topped up. The
clients rendered at **56 fps** in these runs (earlier runs on the same day rendered at 60, for reasons not established), so
compare against runs at a similar rate.

The machine froze now and then during the day, which an idle process running alongside also saw. Each step here comes from the
latest run in which that step was not marked DISTURBED, so the steps of one file can come from different runs.

## Results

"Jumps" are visible discontinuities per minute: **own** ship · **remote** ships · **world** (asteroids). Figures are for the
players named; an average where all four are named.

| Step | Network | Players | Snapshot age ms | Buffer starved % | Prediction error p95 px | Jumps/min own · remote · world |
| --- | --- | --- | ---: | ---: | ---: | --- |
| **normal** | | | | | | |
| Clean loopback | none | all | 22 | 0.4 | 0 | 0 · 0 · 0 |
| Broadband | 20±3 ms each way | all | 42 | 0 | 0 | 0 · 0 · 0 |
| Far server | 70±8 ms | all | 94 | 0 | 1 | 0 · 0 · 0 |
| Mixed room | 1 to 70 ms, one with 25±25 ms and 0.5% loss | all | 23 to 94 | ≤0.3 | ≤5 | 0 · ≤2 · 0 |
| **unstable** | | | | | | |
| Jitter only | 40±40 ms | all | 67 | 1.8 | 19 | 1 · 3 · 0 |
| Loss | 40±10 ms, 5% of messages | all | 65 | 0.2 | 14 | 1 · 0 · 0 |
| Wi-Fi | 25±25 ms, 0.5% | all | 50 | 0.6 | 6 | 1 · 5 · 0 |
| Short TCP stalls | P2 stalls 0.3, 0.8, 1.5 s on 20±3 ms | P2 | 45 | 9 | 0 | 9 · 13 · 17 |
| **degraded** | | | | | | |
| High latency | 200±30 ms | all | 230 | 4.6 | 28 | 3 · 28 · 1 |
| Tight downstream | 30 ms, 512 kbit/s down | all | 84 | 0 | 0 | 0 · 0 · 0 |
| Bad upstream | P3 up: 250±120 ms, 10% | P3 | 22 | 0 | **130** | **29** · 0 · 0 |
| Bad downstream | P4 down: 250±120 ms, 10% | P4 | 318 | **48** | 0 | 0 · **310** · **1108** |
| Everything on P2 | both ways bad, 600/128 kbit/s | P2 | 341 | **55** | **104** | **34** · **266** · **1727** |
| **recovery** (all on 20±3 ms) | | | | | | |
| Cut 3 s | P2 | P2 | 47 | 19 | 0 | 6 · 6 · 6 |
| Cut 10 s | P3 | P3 | 60 | 47 | 0 | 2 · 7 · 0 |
| Cut 20 s | P4 | P4 | 56 | 47 | 0 | 0 · 0 · 0 |
| Stall 2 s | P1 | P1 | 47 | 10 | 0 | 3 · 18 · 39 |
| Stall 5 s | P2 | P2 | 48 | 18 | 0 | 2 · 12 · 16 |

In the single-player steps, the other three players stayed close to their clean figures.

## What it shows

1. **With steady links, latency alone is not visible.** Up to 70 ms each way with little jitter gave no jumps and almost no
   starvation.
2. **Bad downstream is the largest visible problem.** With 250±120 ms and 10% loss inbound, the 100 ms interpolation buffer is
   empty about half the time, and other ships and asteroids jump constantly. Message loss contributes too; the tours do not
   separate the two here.
3. **Bad upstream hurts only the sender.** Their own ship is corrected often (p95 130 px); everyone else sees nothing.
4. **A stall of 5 s disconnects the player for good.** The backlog arrives at once, the server's rate limiter closes the
   connection (`rate limited`, code 1008), and the client treats that code as final. A 2 s stall recovers. From the limits
   (about 32 messages a second sent, a burst of 90, 30 strikes) the threshold should be near 4 s; that figure is calculated, not
   measured. In the lab the client then rejoins in a new seat.
5. **Dropped connections recover.** Cuts of 3 s and 10 s resumed the same seat. A 20 s cut outlasted the 15 s grace period:
   the seat was removed and the player joined again in a new one.

Not a network effect, but seen along the way: the local ship is drawn at its latest 60 Hz tick with no blending between ticks, so
at any other frame rate it advances unevenly (a boosted ship covers 25 px in some frames and 12.5 in others). The jump figures do
not count this.

## How much is noise

Between undisturbed runs of the same step, buffer starvation moved by up to about 2 points, prediction error p95 by up to about
5 px, and jump rates by several per minute. Treat differences of that size as noise, and run a tour two or three times before
claiming an improvement. The heavily degraded steps have only one undisturbed run, so their spread is unknown.
