# Transport laboratory: experimental design and plan

How we will find out whether another transport would make Hull & Havoc's online play better, and by how much. Written at the end
of Phase 0, before any transport was implemented. What the audit found, the feasibility of each candidate and the rerun baseline
are in [transport-lab-phase0.md](transport-lab-phase0.md); this page assumes them.

**Status: proposed.** Nothing here is built. The decisions that need the owner are in [Decisions needed](#decisions-needed).

## What this is for

To decide, from measurements, among three outcomes: keep WebSocket as it is; keep WebSocket and change how it is used; or add a
second transport with WebSocket as the fallback. The result must also say *why*: how much came from the transport, how much from
giving up order or reliability, how much from the encoding.

Not goals: replacing the production multiplayer, a general networking library, peer-to-peer play, or a single score for "best".
It would be a failure to recommend a transport from a comparison in which something else also changed.

## The two ideas the design rests on

**1. Transport and delivery policy are separate axes.** A policy says what each class of message needs. A transport is one way to
provide it. Every configuration is a pair, and every conclusion names the pair of configurations it compares.

**2. Isolating and practical comparisons are different experiments.** The isolating set holds everything fixed but one thing. The
practical set lets each transport do its best. They are run, tabulated and reported separately.

## Message classes

Taken from the code (`src/net/protocol.ts`, `outbound.ts`, `room.ts`, `onlineGame.ts`), not from what such classes usually need.

| Class | Messages | What it needs | Why |
| --- | --- | --- | --- |
| Session | `hello`, `welcome`, `error`, `left` | reliable, ordered | carries identity and the resume token; happens once |
| Room | `room`, `rooms`, `create`, `join`, `start`, `mode` | reliable, ordered | sent on change only, never repeated, so a lost one is never repaired |
| Snapshot state | `snap` (all but `ev`) | newest wins | every value is absolute: positions, lives, scores, `ack`, `over`. A lost one is repaired by the next |
| Snapshot events | `snap.ev` | at most once, soon, or not at all | sounds, haptics, kill feed and banners only. Lives, scores and round end are in the state |
| Inputs | `in.c`, `in.s` | each command at least once, soon | not replaceable: a command that never arrives moves the ship differently from the client's prediction. The server already ignores repeats by number |
| Acknowledgement, view | `in.a`, `in.v`, `ack` | newest wins | cumulative; pace the server's sending |
| Clock | `ping`, `pong` | unreliable is better | a retransmitted ping measures the retransmission |

Two assumptions to test, not accept:

- *No event needs reliable delivery.* If true, repeating events until a snapshot carrying them is acknowledged is enough, and even
  that is only for sound. Test: compare final state and the event log with every event dropped.
- *Rooms and snapshots may arrive on different channels.* Today one stream orders them. With two, the first snapshot of a round can
  overtake the `room` message that says the round began. Test: force both orders.

## Delivery policies

| | Snapshots | Inputs | Everything else |
| --- | --- | --- | --- |
| **P0** one stream | reliable, ordered, with the rest | same stream | same stream |
| **P1** separate streams | reliable, ordered, own stream | own stream | own stream |
| **P2** independent messages | reliable, each independent of the others; older ones abandoned once a newer one arrives | as P1 | as P1 |
| **P3** unreliable state | sent once | as P1 | reliable stream |
| **P4** unreliable state and inputs | sent once | sent once, each message repeating the last unacknowledged commands | reliable stream |

Steps between neighbours each change one thing: P0→P1 separation, P1→P2 ordering, P2→P3 retransmission, P3→P4 the input path.

## Configurations

| | WebSocket (TCP) | WebTransport (QUIC) | Data channels (SCTP) | UDP, native |
| --- | --- | --- | --- | --- |
| P0 | **A0** | **B0** | **C0** | |
| P1 | A1: two sockets | B1 | C1 | |
| P2 | **A2**: snapshots dealt over 4 sockets | **B2**: a stream per snapshot | **C2**: reliable, unordered | |
| P3 | not possible | **B3** | **C3**: no retransmission | |
| P4 | not possible | **B4** | **C4** | **D4** |
| Production | **A\*** | | | |

Bold ones go to full gameplay; the others are only screened on synthetic traffic unless screening says otherwise. C3 has two
variants to screen (one retransmission; a 100 ms lifetime).

- **A\*** is the production server exactly as shipped: `fresh` outbound, permessage-deflate. It is the baseline for every practical claim.
- **A0** is production's delivery with the lab codec (below) in place of deflate. It is the baseline for isolating claims, and
  A\* against A0 measures the codec's own effect.
- **A2** is there because it may be the cheapest win available: several sockets avoid most head-of-line blocking with no new
  protocol. If it closes most of the gap, that is a result worth having before anyone runs a QUIC server.
- **D4** is a reference for what the network allows. It carries the same duties as the rest: sequence numbers, duplicate and stale
  rejection, repeated inputs, a reliable channel for rooms and sessions, tokens for resuming, a paced sending rate that backs off
  under loss, and keepalive. It has no encryption, which is reported and not adjusted for.

### What each comparison isolates

| Question (from the brief) | Comparison | Within one transport? |
| --- | --- | --- |
| Transport, same delivery (2, 3) | A0 : B0 : C0 | no |
| Separation (6) | B0 : B1, A0 : A1 | yes |
| Ordering (1) | B1 : B2, C1 : C2 | yes |
| Retransmission (1, 4) | B2 : B3, C2 : C3 | yes |
| Input path (5) | B3 : B4, C3 : C4 | yes |
| Encoding alone | A\* : A0 | yes |
| Practical worth (8) | A\* : best of A, B, C | no |
| Distance from native (9) | D4 : B4, C4 | no |

The strongest answers to "transport or semantics?" are the within-transport rows, because library, congestion control and
encryption all stay the same.

## Differences that cannot be removed

| Difference | Effect | What we do |
| --- | --- | --- |
| **Encoding.** Production's compression codes each snapshot against earlier ones, so it needs every frame in order | Unreliable delivery forces a different encoding and different packet sizes | One self-contained **lab codec** for every configuration but A\*: today's JSON compressed against a fixed dictionary, about a quarter larger than production's stream. A\*:A0 measures its effect |
| **Congestion control.** Linux TCP is CUBIC; libdatachannel's SCTP is RFC 2581; Google's QUICHE picks BBR or CUBIC by flag and version | "QUIC beat TCP" may be "BBR beat CUBIC". Unreliable messages are congestion-controlled too | Record the algorithm and window; add a TCP Reno run (available in this kernel) to bracket the effect; report the share of time each sender was window-limited |
| **One library per protocol** | A library's faults look like the protocol's | Repeat the deciding comparisons with a second implementation (`webtransport-go`, `pion`) on synthetic traffic |
| **Datagram size.** About 1 200 bytes at most | A larger snapshot must be split, and then any lost part loses it | The codec stayed under 1 050 bytes in all 21 496 snapshots measured; anything larger is split, and the rate reported |
| **Hidden queues.** Each library holds datagrams differently (QUICHE discards one after 1.25 × the lowest round trip) | Loss that netem did not cause | Count library discards apart from network loss |
| **Encryption.** QUIC and data channels always; the lab's WebSocket never | CPU and handshake time | WebSocket runs over TLS wherever CPU or connection time is reported |
| **Closed-loop play.** What a bot does depends on what it sees, which depends on the transport | Different games are compared | Recorded inputs for isolating runs; reactive bots only in practical runs |
| **World divergence.** Even with the same inputs, commands applied a tick later change the world | Runs are not identical, only drawn from the same distribution | Seeds are blocks, not pairs of identical games; entity counts reported per run |
| **Packet-based loss bursts.** netem's burst model advances per packet, so a burst lasts longer for a flow that sends rarely | Bursty-loss results depend on packet rate | Time-based bursts (dead air of 50 to 200 ms) beside the packet-based ones |

## Architecture

Everything goes in `research/transport-lab/`, with its own `package.json`, as the Rust research did. The game's dependencies, build,
type check and tests do not change.

```text
 real client code                       adapter pair                       real server code
 OnlineGame ─ NetConnection ─ socket ─▶ client adapter ══ netem ══ server adapter ─▶ GameServer.connect(transport)
              (`socket` option, exists)   lanes, codec,                lanes, codec,       (`Transport`, exists)
                                          input repeats,               event repeats,
                                          stale filter                 backpressure
```

**Production needs no change.** Both ends already take their connection from outside: `NetConnection` accepts a `socket` factory and
`GameServer.connect` accepts any `Transport`. An adapter can tell a message's class from the start of its text, as the server's own
backlog filter does. What unreliable delivery needs beyond that lives in the adapters:

- *client:* drop snapshots older than the newest delivered (without this, 5 % late snapshots cause 163 corrections a minute); repeat
  unacknowledged commands, up to the protocol's 8 per message (without this, 2 % lost inputs cause 36 a minute; with it, 2);
- *server:* repeat events until acknowledged; report its queue through `buffered()`, so the `fresh` policy keeps working.

The adapters convert between the protocol's JSON and the lab codec, which costs CPU production would not pay. Gameplay results are
unaffected; **CPU and capacity results must not come from converting adapters** (see Phase 5).

An adapter also exposes what is particular to it: `capabilities` (lanes, largest datagram, congestion control) and `stats()`
(round trip, window, bytes queued, discards, losses). There is no lowest-common-denominator interface: a policy asks for a lane
and a configuration that cannot provide it does not exist.

### Three test beds

| | Traffic | Client | Answers | Cost per run |
| --- | --- | --- | --- | --- |
| **L1** synthetic | recorded snapshot sizes and timing | message counter | what each mechanism does | 45 s, four at once |
| **L2** headless game | real server, four real `OnlineGame` clients, recorded inputs, frames at 60 Hz | Node, no drawing | whether it matters to play | 80 s |
| **L3** browser | the same through Chromium | real game page | whether L2 holds in a browser | 80 s |

L2 is where most evidence comes from. The browser lab paused for reasons of its own in up to four of five runs of some steps; a
headless client has no page to pause and still runs the real prediction and interpolation code. L3 confirms a subset. It uses the
Linux Chromium already in WSL, inside the lab's network, so that no transport passes through the relay that ends TCP connections
early today. Phase 0 showed that this Chromium reaches all three browser transports that way. The page must be served from
`localhost` or over HTTPS, or WebTransport does not exist in it. Chrome on Windows is a final check.

## Impairment

netem on the receiving end of each player's link, as the packet lab does now (its placement argument also holds for UDP). Before
any configuration is measured, `validate.py`'s checks run for its protocol, and each run records the kernel's drop counters. **A
run whose observed loss or delay is outside its expected range is not used.** For data channels each run also records the address
pair ICE chose, because it can pick the control link, which is never impaired.

| Family | Values | Notes |
| --- | --- | --- |
| Round trip | 0, 20, 50, 100, 150, 220, 300 ms | |
| Jitter | 2, 5, 15, 30, 60 ms | in order; once with reordering allowed |
| Random loss | 0, 0.1, 0.5, 1, 2, 5, 10 % | |
| Burst loss | 2 % in bursts of 3 packets; dead air of 50, 100, 200 ms at two rates | the current server's weakest point, so it gets the finest steps; the second needs a helper change |
| Bandwidth | 96, 200, 600 kbit/s down; 64 up | with a deep queue and a short one |
| Congestion | a competing bulk TCP flow on the same link | |
| Outage | 0.25, 1, 3, 5, 10 s | start time varied, so it does not line up with a timer |
| Reordering, duplication | 1 % | needs a helper change |
| Profiles | the lab's busy Wi-Fi, 4G on the move, congested line, far server | comparable with earlier results |

## Stages

Not the full product: configurations, round trips, jitters and losses alone would be some 50 000 runs at 12 each. Each stage chooses
the next one's cells.

| Stage | Bed | Cells | Runs | Machine time |
| --- | --- | --- | ---: | ---: |
| 0. Pilot: variance, run length, harness faults | L2 | A\*, A0, B4 × clean, 2 %, 5 % loss × 10 | 90 | 2 h |
| 1. Screening | L1 | 16 configurations × 12 conditions × 5 | 960 | 3 h |
| 2. Main | L2 | 12 configurations × 10 conditions × 12 | 1 440 | 32 h |
| 3. Thresholds: finer steps where stage 2 crossed one | L2 | about 4 × 8 × 20 | 640 | 14 h |
| 4. Outages | L2 | 5 × 5 lengths × 20 | 500 | 14 h |
| 5. Browser confirmation | L3 | 4 × 6 × 8 | 192 | 4 h |
| 6. Capacity | native codec | 4 × 1, 5, 10, 25 rooms and beyond × 5 | 100 | 3 h |

About 72 hours unattended, in overnight pieces that can stop and resume. The counts for stages 2 to 4 are placeholders until the
pilot measures the variance.

## Measures

A few primary measures decide; the rest explain. Definitions are fixed before stage 2.

**Primary** (per player, then averaged over the four players of a run):

| Measure | Definition | Smallest difference that matters |
| --- | --- | ---: |
| **Freeze share** | % of frames in which some remote entity is held still because its extrapolation limit has passed (`holding`) | 1 point |
| **Longest freeze** | longest unbroken stretch of such frames, including one still open at the end | 150 ms |
| **State age when drawn** | server time now minus the tick being drawn, p95 over frames | 50 ms |
| **Visible corrections** | own-ship corrections over 20 px, per minute, respawns excluded | 2 /min |
| **Recovery** | from the link's return until drawn state is within 300 ms of the server's for 2 s | 500 ms |

The differences are proposals based on the existing release thresholds, not on playtests; see the decisions.

**Explanatory**

- *Transport:* one-way delivery delay per class; messages lost, late and discarded, by cause; retransmissions; window and time
  window-limited; send queue; time to connect and reconnect; application bytes and wire bytes separately (wire bytes from the
  kernel's counters, never estimated).
- *State:* snapshot age at arrival; gaps between arrivals that move state forward; stale and superseded shares; prediction error;
  corrections and their size; time to converge after an impairment.
- *Play:* input to visible response (prediction makes this nearly constant; measured to prove it); input to authoritative
  confirmation; remote position error against the server's truth; visible jumps; events late or missing.
- *Resources:* CPU seconds of server and client, memory, event-loop delay, tick time and overruns, garbage collection, bytes per
  player and room.

Snapshot rate is never reported as smoothness, nor message delay as input lag. Distributions are reported as median, p95, p99 and
maximum *within* a run, and the spread of those *between* runs.

## Statistics

- **The run is the observation.** The four players of a run share a server and a world; they are averaged, not counted as four. (The
  existing summary tool counts them as four, so its figures are not reused for inference.)
- **Blocks.** A block is one run of every configuration at one condition with one seed, in random order, close in time. Comparisons
  are differences within blocks, which removes slow drift of the machine.
- **Run length.** 10 s discarded, 60 s measured. The pilot checks both.
- **Repetitions.** From the pilot. As a guide, the old lab's 25 s steps give a between-run standard deviation of about 1.7 points
  for time past the newest snapshot at 1 % loss; seeing a 2-point difference at 80 % power then takes about 11 runs a side.
- **Stopping.** Add blocks until the 95 % interval's half-width is under half the smallest difference that matters, or to 30.
  Stopping depends on precision only, never on which way the result points.
- **Reporting.** Differences with bootstrap 95 % intervals over blocks. Holm's correction across the primary comparisons. Each is
  labelled *better*, *worse*, *equivalent* (whole interval inside the smallest difference that matters) or *undecided*.
- **Anomalies.** Exclusion rules are written before the runs (observed impairment out of range, host stall, tick rate below 58).
  Every excluded run is listed with its reason. An odd run that breaks no rule stays in.

## Predictions, written before measuring

Hypotheses, so that the results can contradict them.

1. **One stream is one stream.** B0 and C0 freeze about as much as A0 under loss: moving to QUIC alone does not help.
2. **Independence gives most of the benefit.** B2 comes close to B3, because the interpolation delay (100 ms or more) hides one or
   two missing snapshots. The remaining difference is bytes and recovery.
3. **The benefit grows with round trip.** A retransmission needs at least one round trip plus the time to notice the loss, which is
   slow at 30 packets a second. Below about 30 ms the interpolation delay covers it and transports should tie.
4. **Unreliable does not mean unlimited.** A congestion window shrinks with loss to roughly 1.22/√p packets, while the game needs
   30 × RTT in flight. At 80 ms that is no limit in practice; at 300 ms it should bind near 2 % loss for datagrams too.
5. **Long bursts hurt everyone, but TCP most.** With three or more consecutive snapshots lost, datagrams freeze as well, for about
   as long as the burst; TCP freezes for the burst and its recovery.
6. **After an outage QUIC recovers sooner than TCP, not at once.** Both back off their probe timers. UDP should be fastest.
7. **Inputs matter less than snapshots.** P4 improves corrections, not freezes.
8. **A2 recovers most of the gap** to B2 at moderate loss.

## Correctness comes first

A configuration enters the matrix only after passing one shared suite, first over a scripted channel that loses, repeats, delays and
reorders chosen messages, then over netem.

- *Authority:* no message changes the world except through the server's input queue; malformed, stale and repeated inputs are harmless.
- *Exactly once:* each command moves the ship once, whatever was repeated; a boost, laser or shot is never doubled.
- *Convergence:* after the channel heals, every client's drawn world equals the server's within a fixed time.
- *Rounds:* round start and end, scores, lives and revives match the server's log, including with `room` and `snap` in either order.
- *Sessions:* resume works mid-round, a late attempt never takes the seat back, and no message reaches another room.
- *Production untouched:* the existing 2 000-test suite passes with no change to `src/net` or `multiplayer/`.

## Deciding

A new transport is **worth adopting** for Hull & Havoc if, against A\* and in the browser as well as headless, it

1. improves at least one primary measure by more than the smallest difference that matters, interval excluding zero, in **at least one of
   the realistic profiles**, not only at 5 to 10 % random loss; and
2. is not worse by that much on any primary measure in any other profile; and
3. passes the correctness suite; and
4. can be hosted and falls back to WebSocket without the player noticing.

If A1 or A2 meets the first three, it wins over a new protocol unless that protocol is better again by the same margin. Performance,
deployability and suitability for a future native game are three separate verdicts. No weighted total is planned; configurations are
shown as a Pareto front of freeze share, bytes and server CPU.

## Phases and gates

| Phase | Delivers | Goes on only if |
| --- | --- | --- |
| **1. Foundations** | codec with round-trip tests; adapter contract; A\* and A0; L1 and L2 harness; recorded inputs; UDP and QUIC checks in `validate.py`; result format and analysis; pilot | A\* in L2 agrees with the browser lab's baseline; repeated clean runs show no freezes; two identical configurations come out *equivalent* |
| **2. Transports** | B (P0 to P4), then C, then D4, then A1 and A2; each through the correctness suite | each passes, and its observed impairment is verified |
| **3. Controlled experiments** | stage 1, second implementations, first answers on mechanism | cells for stage 2 chosen and written down |
| **4. Gameplay experiments** | stages 2 to 5 | |
| **5. Capacity** | the finalists with the codec built into the server on a branch; CPU, memory, rooms, server and load generator on separate cores | |
| **6. Report** | tables, plots and the recommendation, regenerated from raw data by one command | |
| **7. Interactive lab** | the existing lab console gains a transport selector; side-by-side replay of recorded runs | only if phase 4 found a difference worth seeing |
| **8. Review** | an adversarial pass over design, code and conclusions; reruns | |

The first gate matters most. **Two copies of the same configuration must come out equal** before any difference between two others
is believed.

After phase 3 there is a real chance to stop: if screening shows A2 within the smallest difference of B3 everywhere that is
realistic, phases 4 and 5 shrink to confirming that.

### Raw data

One directory per run: a manifest (configuration, condition, seed, block, commit, library versions, kernel, host load), per-message and
per-frame records, and observed impairment. Per-run summaries are committed; the bulky records are not, and their checksums are.
(Today every packet-lab report lives only in a gitignored folder on one machine.)

## Risks

| Risk | Sign | Response |
| --- | --- | --- |
| The harness, not the transport, makes the difference | identical configurations differ | the first gate |
| A Node library is weak or abandoned | crashes, unexplained discards | second implementation; report as a finding about deployability |
| WSL's scheduling adds pauses | late clock messages, tick rate under 58 | exclusion rules; finalists repeated on a Linux machine |
| Loss models favour one protocol's packet rate | rankings differ between burst models | report both |
| Headless results do not hold in browsers | stage 5 disagrees | the browser result wins for deployment claims |
| The work outgrows its value | phase 3 shows small differences | stop at the gate |

## Decisions needed

Each has a default, which is what happens if nothing is said, except the first and third, which need an actual yes.

1. **Changing the privileged lab helper.** Dead-air bursts, duplication and percentage reordering need new options in `hh-netlab`, which is
   installed as root. *Proposal: yes; the change is reviewed as a diff, then you run the installer.* Without it those rows are dropped.
2. **What counts as a difference worth having.** The table under [Measures](#measures) sets the bar for the final recommendation.
   *Default: as proposed.* A short blind playtest later could check them.
3. **Machine time.** About 72 hours unattended, headless except about 4 hours of browser windows. The machine should be otherwise idle
   meanwhile. *Proposal: overnight pieces, starting with the 2-hour pilot; I ask again once the pilot gives real numbers.*
4. **How far to take native candidates.** *Default: one plain UDP reference; no ENet and no separate native QUIC client.* The headless
   QUIC client already is a native one, and ENet offers the same delivery choices as D4.
5. **A server on the real internet.** Everything above is emulated on one machine. A small VPS for a week would test real paths, UDP
   blocking and HTTP/3 set-up. *Default: not now; revisit after phase 4.* It costs a little money and needs a domain name.
6. **Phones.** *Default: desktop Chromium and Firefox measured; Android and iOS assessed from documentation, plus one check on your phone.*
