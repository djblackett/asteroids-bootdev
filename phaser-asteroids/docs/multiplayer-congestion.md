# Congestion and snapshot freshness

The packet lab ([multiplayer-packet-lab.md](multiplayer-packet-lab.md)) found that a link slower than the game froze the other
ships for the whole of a 30 s bandwidth limit (longest underrun 25 to 30 s), and that the snapshots queued during it kept them
frozen for another 19 to 38 s after the link recovered. The server wrote 30 snapshots a second to every client whatever the
client could take, and everything it could not take queued. This page is about the change that makes the server send each
client the newest state its link can carry, and what it measured.

## Results

Packet lab, 2026-12-19, packet layer only, every player connected straight to the game server (direct mode), four bot clients,
the default prediction (`bounded`, `catchup`) and interpolation (`hybrid`) unchanged. Two tours: `release-stress` (independent
impairments, each followed by a measured 40 s recovery on a clean 40 ms link) and `release-recovery` (one cumulative experiment).
Configurations: **legacy** without compression (the server before this change: two runs), legacy with compression (one run, to
separate what compression does from what the policy does), and **fresh** with compression (the default now: two runs of the
cumulative tour, three of the stress tour, the first only up to "Half-second round trip") and without (one run each). Means over the four players of every clean run;
ages are by the server's clock (how old the newest snapshot a client had was), so on a path of 250 ms each way no configuration can be fresh by the 300 ms definition (marked *path*).

**Congestion now degrades gracefully and boundedly.** Snapshot age (p95), and how long after the start of the step until it
stayed under 300 ms for 2 s:

| step | legacy | legacy + deflate | **fresh + deflate** | fresh, no deflate |
| --- | ---: | ---: | ---: | ---: |
| 300 kbit/s, sustained (stress) | 12.7 s, never | 0.08 s | **0.09 s** | 0.43 s, never |
| 300 kbit/s, sustained (cumulative) | 9.1 s, never | 0.09 s | **0.09 s** | 0.35 s |
| 96 kbit/s, sustained (cumulative) | 26 s, never | 3.8 s | **0.30 s** | 0.96 s, never |
| collapse to 48 kbit/s (cumulative) | 42 s, never | 12.4 s, never | **0.57 s**, never | 2.4 s, never |
| 250 ms each way at 200 kbit/s (cumulative) | 90 s | 0.32 s | **0.40 s** | 1.2 s (all *path*) |
| 64 kbit/s and 2 Mbit/s flapping (cumulative) | no data: every seat lost | 6.6 s, never | **0.48 s** | 2.7 s |
| "Barely usable": 500 ms, 10 % loss, 600 kbit/s | 21 s | 6.6 s | **1.8 s** | 2.5 s (all *path*) |
| 10 % loss, 80 ms | 11 s | 0.26 s | **0.44 s** | 0.50 s |

The oldest state any client held (largest age) under the worst limits: legacy 22 s (stress) and 43 s to 2.4 minutes (cumulative,
where every step inherits the last one's backlog); fresh + deflate 2.6 s at worst ("Barely usable"), about 1 s or less everywhere else (outages aside).
The server never held more than about 1 KiB in user space for a client under fresh (legacy: up to 4.6 MiB), the kernel's send
queue stayed under 11 KiB (legacy: up to 3.2 MiB), and netem's queue at most about 12 packets (legacy filled its 1 000).

**Recovery is prompt once the bandwidth returns.** Snapshot age when the recovery step began, and how long until fresh:

| recovery after | legacy | legacy + deflate | **fresh + deflate** |
| --- | ---: | ---: | ---: |
| "Barely usable" | 22.7 s old; 2.7 s | 6.9 s old; 0.8 s | **1.0 s old; 0.47 s** |
| 10 % loss | 11.8 s old; 2.2 s | 0.24 s old; 0.1 s | **0.18 s old; 0.05 s** |
| the 300 kbit/s limit (stress) | 13.5 s old; 16.6 s | at once | **at once** |
| 48 kbit/s, back to 2 Mbit/s (cumulative) | 44 s old; never (30 s) | 13 s old; 29 s, 3 of 4 players never | **0.45 s old; 0.51 s** |
| the sudden delay (cumulative) | 91 s old; never | 0.31 s old; 0.33 s | **0.38 s old; 0.64 s** |
| the flapping link: final recovery | every seat already lost | 5.8 s old; 1.8 s | **at once** |

The longest freeze of the other ships (longest underrun) after the bandwidth limit: legacy 46 s, fresh 0. In the cumulative tour
under legacy, every player's connection was lost after the outage, their seats expired and no client got back in.

**Where compression and the policy each come in.** Compression alone (legacy + deflate) makes the game fit any link above about
100 kbit/s, which removes the 300 kbit/s problem entirely, but leaves the unbounded backlog for anything slower or lossier: at
96 kbit/s, at 48, on a flapping link and in "Barely usable" its snapshots were 4 to 12 s old (p95) and took up to 29 s to recover.
The policy alone (fresh, no deflate) bounds everything (worst p95 2.7 s) but at four times the bytes it gets fewer updates through.
Together they are the best, or within noise of it, in every step except 10 % loss (below) and the sudden delay (80 ms older).

**Costs.**

- **Under heavy random loss** (10 % at 80 ms) fresh is slightly worse than legacy with compression: 444 against 261 ms (p95),
  16 snapshots a second against 30. TCP's retransmissions delay acknowledgements and the policy reads that as queueing and slows
  down, which does not help, since the loss is not of its making. Both are far better than the old server (11 s).
- **Clean links**: the same as before within noise (snapshot age 58 to 77 ms against 50 to 76, 30 a second, no corrections).
- **A longer path**: a step from 40 ms to a 500 ms round trip costs a drain or two (one round trip each without snapshots) and is
  then at the full rate (29.8 a second, age as legacy's).

**Local responsiveness and remote motion** follow the age. Under the limits where legacy collapsed, its own-ship corrections
ran at 78 to 700 a minute (mostly over 300), bounded prediction held the controls 70 to 100 % of the time and other ships were drawn 200 to 400 px
from the truth (p95); under fresh + deflate the same steps had 0 to 46 corrections a minute (46 only in "Barely usable"), held
controls under 2 % except in "Barely usable" (33 %) and at 10 % loss (6 %) and remote errors of 7 to 30 px (96 px in "Barely usable").

A fault the packet lab found in the first fresh runs (a path 50 to 100 ms longer read as a standing queue for good, so the rate
stayed cut: 15 snapshots a second on a clean 80 ms link) was fixed (drains are checked from 50 ms of queueing, and a clean sample
50 ms above the base moves it), covered in `outbound.test.ts`, and the fresh runs above are all after the fix. The runs before it
are listed below and not pooled.

Reports pooled (`node lab/packet/summarize.mjs --congestion <reports>`):

- legacy: `2026-12-19T07-54-10-881Z`, `07-59-19-934Z`, `08-52-05-369Z`, `08-57-13-997Z` (`-legacy-nodeflate`)
- legacy + deflate: `2026-12-19T08-29-10-479Z`, `08-34-19-932Z` (`-legacy`)
- fresh + deflate: `2026-12-19T13-54-01-624Z` (its steps from "Half-second round trip" on are left out: every page stopped drawing, the screen had gone idle), `13-59-20-815Z`, `14-17-02-541Z`, `14-22-10-628Z`, `14-29-10-332Z`
- fresh, no deflate: `2026-12-19T14-05-37-047Z`, `14-10-43-615Z`
- before the fix, not pooled: `2026-12-19T08-05-48-520Z`, `08-11-18-180Z`, `08-17-38-208Z`, `08-22-49-332Z`, `08-40-38-165Z`, `08-45-46-619Z`, `09-03-34-474Z`, `09-08-44-390Z`

## Where the backlog was

A snapshot written by the room passes four buffers before the client's TCP sees it. None of them dropped anything; none of them
told the game they were filling.

| Layer | Who holds the bytes | Bounded? | Visible to the server? |
| --- | --- | --- | --- |
| Application | the room called `send` for every snapshot | no | it is the server |
| WebSocket (`ws`) | frames waiting for permessage-deflate, then the socket | no | `bufferedAmount` |
| Node's socket | `writableLength`: what the kernel would not take yet | no | `bufferedAmount` includes it |
| Kernel TCP | the send buffer, auto-tuned up to `tcp_wmem` max (4 MiB on Linux 6.x) | yes, but seconds at game rates | no (no `SO_SNDBUF`, `TCP_NOTSENT_LOWAT` or `SIOCOUTQ` from Node) |
| Network | a router's queue (netem's: 1 000 packets) | yes, by packets: 1.5 MB of full segments | no |

`ws.send` never refuses and never blocks. Under the old policy, at 300 kbit/s against a need of about 430 kbit/s, Node's own
buffer grew by about 16 KB a second for as long as the limit lasted, and the kernel's send buffer and the router's queue sat full
in front of it. Every snapshot in all of those was obsolete when it was written: only the newest matters to a client.

The old packet lab had a fifth buffer of its own: its relays read whatever the server wrote at once (the stream proxy ignored
`write()` returning false), so the server's socket never backed up and the backlog sat in the relay's memory. That was faithful
to the old server's outcome, since the server ignored backpressure anyway, but a server that watches its socket would have seen
nothing. Packet-layer tours now connect the players straight to the game server ([Lab changes](#lab-changes)).

## What the server does now

`src/net/server/outbound.ts`, one `Outbound` per connection, policy `fresh` (the default; `legacy` keeps the old behaviour for
comparison, `MP_OUTBOUND=legacy`). Everything the server sends goes through one of two lanes:

- **Reliable**: welcome, room, errors, pongs, `left`. Written at once, in order, never dropped, never held. They are small and
  rare; delaying a room change behind snapshots would be wrong.
- **Snapshots**: supersedable. At most one waits. A newer snapshot replaces the waiting one; the events of the replaced one
  (sounds, kill-feed lines) are carried over to the next one sent, the oldest dropped beyond 64. Positions, scores and lives are
  absolute in every snapshot, so a skipped snapshot loses nothing the client needs.

A waiting snapshot is written when all of these hold:

1. **The socket has taken everything before it**: `bufferedAmount` at most 1 KiB. This alone keeps the user-space buffers
   empty, but it cannot see the kernel or the network: the kernel's send buffer takes megabytes before Node buffers anything.
2. **The snapshot rate allows it**: one every `interval` server ticks, 2 (30 Hz) normally, down to 12 (5 Hz).
3. **The delivery window is open.** The client acknowledges the newest snapshot it has (`a` on its input batches, or an `ack`
   message of its own when it sends no inputs). From that the server knows, per connection, the round trip of each snapshot, the
   lowest seen (the path's base) and how many bytes the client received over the last round trip (at least 250 ms). The window is
   shut when the oldest unacknowledged snapshot has been out longer than the base plus 300 ms, or when what is in flight would
   exceed what the path delivers in that time. While the path shows no queue the window is twice that, so a rate that was cut
   can double each round trip; before the rate is known, six snapshots may be in flight.

So whatever is queued anywhere on the path, kernel and routers included, is bounded by about 300 ms of what the path actually
carries, and the snapshot that goes is always the newest.

The rate follows the acknowledgements, AIMD-style on the interval: queueing (round trip above the base, smoothed against
jitter) over 100 ms, or a full window, lengthens the interval by half, at most once per round trip; under 50 ms shortens it by
a third every 250 ms. A slower rate is not needed for correctness (the window already bounds the queue) but it keeps each
snapshot on a slow link younger: sending fewer, so each waits less behind the others.

Three special cases:

- **Probe.** When acknowledgements have stopped for 500 ms with the window shut (an outage, a client gone blind), one snapshot
  goes anyway every 500 ms, so the first acknowledgement after the outage arrives as soon as the path does.
- **Drain.** A rise in round trip cannot tell a standing queue from a longer path (a new route, a congested radio). Queueing that
  stays over 100 ms for a second makes the server send nothing until everything in flight is acknowledged (at most every 4 s).
  The next snapshot then crosses an empty path: if its round trip is still high, the path got longer and the base follows it;
  if not, the queue was ours and is gone.
- **A client that stops reading.** Snapshots cannot pile up (one waits), but reliable messages could. Over 1 MiB waiting in user
  space closes the connection with **4005**; the client treats it as any close it did not ask for and resumes on a new
  connection, which starts empty, within the 15 s seat grace. This is the controlled resynchronisation: a resumed connection's
  first snapshot is the current world.

### Isolation

The room encodes each tick's world once and shares the text between members (only `me`, `ack` and `idle` differ, and they are
spliced in); each member's `Outbound` decides alone whether its copy goes. Nothing in it blocks, waits or reads the clock beyond
the server's; a congested connection holds one string and a few hundred bytes of bookkeeping. The room's tick, the simulation,
the other members' snapshots and their pacing do not depend on it (`multiplayer/tests/congestion.test.ts`). An acknowledgement
can only acknowledge a tick its own connection was sent, and paces only that connection: a client cannot slow anyone else, and
can only make its own snapshots rarer.

### Protocol

Backward compatible, no version change: `welcome.acks: true` invites acknowledgements; a client that sees it sends `a` (the
newest snapshot tick it has) on every input batch, or an `ack` message of its own at most every 30 ms when no inputs are going
(watching, dead, between rounds, controls held). Never both: a flying client that sent both would come near the rate limit of 60
messages a second. An older client sends none, and the server then has no window and sends at the full rate, gated only by its
socket (still never more than one snapshot waiting). New close code 4005. Nothing about prediction or interpolation changed:
the client receives fewer snapshots on a slow link, which both already handle (a lengthening gap is what the adaptive
interpolation delay is for).

### Alternatives considered

- **`bufferedAmount` alone.** Simple, and enough to stop the unbounded growth in Node, but blind to the kernel's send buffer:
  with 4 MiB of autotuned buffer in front of a 300 kbit/s link, snapshots would still wait for tens of seconds with
  `bufferedAmount` at 0. The gate is kept as the first test because it is free.
- **`TCP_NOTSENT_LOWAT`.** Would keep the kernel's unsent bytes small, but Node has no per-socket `setsockopt`; the sysctl
  `net.ipv4.tcp_notsent_lowat` is per network namespace, i.e. for the whole server, and needs root. It also does nothing about
  the router's queue, which the acknowledgement window bounds. Worth setting on a dedicated host (it makes the socket gate see
  the kernel), not required.
- **A lower fixed rate, or a rate from the measured bandwidth only.** A fixed rate wastes good links; a rate-only controller
  cannot tell a queue from a longer path without the drain.
- **Closing a slow connection early.** A reconnect cannot make a slow link faster; it only throws away TCP's state. Used only
  for a client that is not reading at all.
- **Delta-encoded snapshots or a binary format.** The largest single saving available in principle (`me` is 45 % of a snapshot
  and changes little), but a protocol redesign. permessage-deflate gets most of it without touching the protocol
  ([Bandwidth](#bandwidth)).

## Bandwidth

`npm run lab:bandwidth`: the real server, four ships under seeded random inputs (shooting half the time), one minute, the
snapshots one player gets.

One minute, 1 774 snapshots, seed 7. Uncompressed: mean 1 650 B, p95 2 000 B, max 2 285 B, about 409 kbit/s on the wire at 30 Hz
(payload, the WebSocket header and one TCP/IP segment's 52 bytes of headers each).

| field | mean B | share |
| --- | ---: | ---: |
| `me` (the player's own full ship state, for prediction) | 738 | 44.7 % |
| `ast` (asteroids) | 439 | 26.6 % |
| `shots` | 114 | 6.9 % |
| `ships` (the others) | 79 | 4.8 % |
| power-ups, UFOs, events, UFO shots, the rest | 280 | 17 % |

permessage-deflate with context takeover (each snapshot compressed against the ones before it), as `ws` does it:

| window bits, memLevel, level | mean B | p95 B | ratio | kbit/s at 30 Hz | zlib memory per connection |
| --- | ---: | ---: | ---: | ---: | ---: |
| none | 1 650 | 2 000 | 1.00 | 409 | 0 |
| 15, 8, 6 (zlib's default) | 257 | 344 | 6.43 | 75 | 263 KiB |
| 14, 8, 3 | 298 | 425 | 5.53 | 85 | 199 KiB |
| **13, 7, 3 (shipped)** | **317** | **448** | **5.21** | **89** | **103 KiB** |
| 12, 6, 3 | 351 | 503 | 4.70 | 98 | 55 KiB |
| 11, 6, 3 | 438 | 890 | 3.77 | 118 | 47 KiB |
| 10, 5, 3 | 769 | 912 | 2.15 | 198 | 27 KiB |

A 13-bit window (8 KiB) still holds the previous snapshot or two, which is where the saving comes from; below 11 bits it no
longer does and the ratio collapses. 13 bits costs 40 % of the default's memory for 81 % of its saving; at the server's cap of
1 000 sessions that is about 100 MiB at most. Compression takes about 0.05 ms a snapshot. At 30 Hz the headers become a third of
what goes on the wire (52 of about 370 bytes a snapshot), which is why the wire rates the packet lab measures (90 to 125 kbit/s
with deflate) are above the payload's.

Fewer snapshots cost more bytes each, as each differs more from the last, but not much:

| interval (ticks) | rate | mean B (shipped deflate) | kbit/s |
| ---: | ---: | ---: | ---: |
| 2 | 30 Hz | 317 | 89 |
| 4 | 15 Hz | 329 | 46 |
| 6 | 10 Hz | 335 | 31 |
| 12 | 5 Hz | 352 | 16 |

So with compression the game needs about 90 kbit/s per player at the full rate and about 16 kbit/s at the slowest; without it,
about 410 and 80. The outbound policy's 5 Hz floor fits a 48 kbit/s link (the cumulative tour's collapse) with room for headers
and retransmissions.

Not done, and why: the remaining large item is `me`, 45 % of an uncompressed snapshot. It changes little between snapshots, so
deflate already removes most of it; a delta encoding or a binary format would save more but is a protocol redesign. Sending the
player's own state less often than the world would hurt prediction, which reconciles from it on every snapshot.

## Lab changes

- **Direct mode.** In the packet lab a packet-layer tour now hands each player's accepted socket to the game server's own HTTP
  server (`--proxied` keeps the relays). The server writes into the socket whose packets netem impairs; its `bufferedAmount`,
  its kernel send buffer and its acknowledgements are the real ones. Message- and stream-layer impairment is then unavailable;
  those variants keep the relays, and the acknowledgement window still works through them (acknowledgements cross the same
  impaired relays), but the socket gate cannot see a relay's buffer.
- **One netem change per step.** A tour step's `clear all` and its own settings used to reach netem one by one, and the clean
  link in between deleted the qdisc and dropped whatever it held queued. They now go as one change, in place, so a backlog is
  carried into the next step (or drained by it) as on a real link.
- **Flags**: `--outbound legacy|fresh`, `--deflate on|off`; the report name ends with them. The message proxy offers the browser
  the server's own compression, so the stream and packet layers carry compressed bytes as a real connection would.
- **Report**: a Congestion table (see [multiplayer-lab.md](multiplayer-lab.md)): snapshot age at the start, largest and at the
  end of each step; **fresh after**; what the server sent and superseded, its interval, queueing estimate and oldest
  unacknowledged snapshot; user-space buffer; the kernel's send queue and netem's backlog (read every second); wire rates.
- **Tours**: `release-stress` now runs each impairment from a recovered link and follows it with a measured 40 s recovery, so
  each impaired step is an independent measurement (a step that started with snapshots over 1 s old is marked `inherited`) and
  each recovery step measures how long the impairment outlived itself. `release-recovery` is the cumulative experiment: no
  settling between steps, sustained limits around and below the compressed need, a collapse, a sudden delay, an outage, a
  flapping link and a recovery after each.

## What is left, and is TCP's

The server can decide what to send and when; it cannot change how TCP delivers it. What remains in the measurements:

- **Head-of-line blocking under loss.** A lost segment holds back everything behind it until the retransmission arrives, at
  least one round trip and often a retransmission timeout (200 ms minimum on Linux, 300 ms on Windows). At 10 % loss the others
  still froze for up to 0.9 s and snapshots were 0.4 s old (p95); in "Barely usable" (10 % loss, 500 ms) up to 4.9 s and 1.8 s.
  No send policy can deliver the next snapshot past a hole in the stream. The policy's own reaction makes it slightly worse here
  (it reads retransmission delay as queueing and halves the rate; [Results](#results)).
- **Retransmission backoff after an outage.** During an outage TCP doubles its retransmission timeout at each failed attempt
  (0.2, 0.6, 1.4, 3.0, 6.2 s after the first loss, for a 200 ms timeout). When the link returns, nothing moves until the next
  attempt, and when that is depends on where the outage ended in the doubling sequence and on the timeout TCP had computed
  before it, which is longer for a sparse stream (its acknowledgements are delayed). After the 5 s outage the clients were
  fresh again 1.1 s after it ended in one configuration and 3.8 to 4.3 s in the others, legacy with compression included, so it
  is not the policy: the stream size and the timer are. After the 8 s outage every configuration that had not already lost its
  seats was fresh within 1.1 to 1.5 s. Where the backoff outlasts 8 s of silence the client gives up on the socket and resumes on
  a new one, which is faster than waiting; a shorter silence limit would recover sooner after long outages but would also
  reconnect on links that are only slow.
- **The path's own delay.** On 250 ms each way nothing can be fresher than about 250 ms plus the interpolation delay; the policy
  adds nothing to it (age p95 299 ms, as legacy's).
- **Queues the server cannot see.** Node exposes neither the kernel's send queue nor `TCP_NOTSENT_LOWAT` per socket, and nothing
  shows a router's queue. The acknowledgement window bounds what can be in them (the lab measured at most 11 KiB in the kernel and
  12 packets in netem under fresh) but only after a round trip; a link that collapses is overfilled by up to one window's worth
  (300 ms of the old rate) before the acknowledgements say so. On a host the server owns, `sysctl -w
  net.ipv4.tcp_notsent_lowat=16384` would let the socket gate see the kernel too.
- **Congestion control is the connection's, not the game's.** After an idle spell or a timeout TCP restarts slowly (slow start,
  `tcp_slow_start_after_idle`), and its congestion window is shared by every message on the connection: reliable messages and
  snapshots cannot be given different priorities inside one TCP stream, only kept from piling up in front of it.
- **The other direction.** Inputs and acknowledgements go up the same kind of TCP connection. The server's input policy
  (`catchup`) handles late inputs; a congested upload still delays both, and the acknowledgements then make the server slow down
  a little more than the download alone would need.

A datagram transport (WebTransport, WebRTC data channels: not done here) would remove the first two at their root: a lost or
late snapshot would cost only itself, and an outage would end when the link does. The outbound policy carries over unchanged
(it already treats snapshots as unreliable and acknowledged), and so does the lab ([Future transports](multiplayer-packet-lab.md#future-transports)).

## Tests

- `multiplayer/tests/outbound.test.ts`: the lanes (legacy and fresh identical with no feedback, supersede, carried events and
  their cap, reliable messages never held), and a deterministic link simulator (a FIFO bottleneck the server cannot see, the
  client acknowledging every two ticks) comparing the policies: at 250 kbit/s legacy's snapshots are over 10 s old, fresh's
  under 0.5 s; recovery from 150 kbit/s within 2 s (legacy still over 5 s behind); a collapse to 45 kbit/s stays bounded; a jump
  from 40 to 520 ms round trip returns to 30 Hz; an outage; a jittery clean link keeps 30 Hz.
- `multiplayer/tests/congestion.test.ts`: one stuck connection among four costs the others no snapshot and the room no tick, holds
  one snapshot, gets every missed event in the next, and is closed with 4005 past 1 MiB (never under legacy); acknowledgements
  parse, are invited only under fresh, cost no strikes, are ignored outside a room and cannot be forged.
- `multiplayer/tests/outbound-host.test.ts`: real sockets: deflate negotiated, snapshots compressed, the welcome never (with the
  threshold at 0, so only the exemption keeps it plain); the real client acknowledging in its batches while flying, alone while
  watching, and never both.
- `lab/tests/congestion.test.ts`: direct mode, one netem change per step, the kernel's queues parsed, recovery timing.
