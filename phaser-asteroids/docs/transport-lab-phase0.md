# Transport laboratory: Phase 0 findings

What was found when the multiplayer code, the earlier network experiments and the candidate transports were examined, before
designing the transport comparison. The design that follows from it is in [transport-lab-design.md](transport-lab-design.md).
Measured 23 and 24 December 2026 at commit `799a5ff`. No transport was implemented and no production file was changed.

## Findings

1. **The lab can support a fair comparison of TCP, QUIC, SCTP and UDP.** All four ran over the packet lab's links, netem dropped packets
   of each, and an unmodified Chromium reached the server by WebSocket, WebTransport and data channels with no relay in between.
   The harness needs work first ([Gaps](#gaps)).
2. **The published loss results overstate today's problem.** They predate the `fresh` send policy and compression. On the current
   server, 5 % random loss gives 4.8 % of frames past the newest snapshot, against 25 % with the old settings. **No improvement
   showed under bursty loss**, which is where another transport has most room to help.
3. **Latency alone is not the problem**, as published: with the old settings nothing froze up to 220 ms. The current policy
   had short lapses at 220 ms in two of three runs ([Baseline](#baseline)).
4. **Unreliable delivery cannot simply be switched on.** Today's client misbehaves if a snapshot arrives late, and a lost input is
   never made up. Both can be handled outside production code.
5. **Snapshots fit in one datagram without a new binary format.** The present JSON, compressed against a fixed dictionary, never
   exceeded 1 043 bytes in 12 simulated minutes of four-player play.
6. **Hosting is the main obstacle to WebTransport, not browsers.** Every major browser now has it. Caddy, which the staging plan puts
   in front of the server, does not.

How far each kind of statement can be trusted: tables are measurements; anything marked *hypothesis* has not been tested; the
compatibility section is from documentation, not from devices.

## What exists

| Part | Reused as it is | Needs extending |
| --- | --- | --- |
| Connection seams | `NetConnection` takes a `socket` factory; `GameServer.connect` takes any `Transport` | `OnlineScene` passes no factory, so the browser test bed must inject one |
| Send policy (`outbound.ts`) | already treats snapshots as replaceable and acknowledged | counts lost bytes as delivered, because acknowledgements are cumulative |
| Impairment (`hh-netlab`) | a link per player, netem on ingress, each direction separately, protocol-blind | time-based bursts, duplication, percentage reordering; at most four player links |
| Validation (`validate.py`, `probe.py`) | the method: check observed against configured | TCP only |
| Edge relay | not used by the new tests | ends the browser's TCP connection early, refuses UDP |
| Game probe (`lab/web/probe.ts`) | snapshot gaps and age, corrections, jumps, error against the server's truth | the share of time entities are *held still*, as a primary measure |
| Transport figures | `ss` for TCP | QUIC and SCTP need library statistics plus the kernel's counters |
| Analysis (`summarize.mjs`) | not for inference: it counts the four players of a run as four samples | run-level statistics, intervals, plots |
| Deterministic simulation (`lab/sim`) | the simulated clock and channel | used here for the delivery check |

## Baseline

The packet lab's `release-ladder-packet` tour in direct mode: four Chromium pages played by bots, 25 s per step, 80 ms round trip in
the loss steps. *Old* is the legacy send policy without compression, which is what the published ladder measured. *Current* is the
server's defaults. Each figure is the mean over runs of the mean over four players, ± the standard deviation between runs.

| Step | Past newest, published (%) | Old, rerun (%) | **Current (%)** | Longest, old (ms) | **Longest, current (ms)** | Snapshot age p95, old (ms) | **Age p95, current (ms)** |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 80 ms, 0.5 % loss | 0.9 | 0.7 ± 0.1 | **0.6 ± 0.1** | 45 ± 7 | **52 ± 10** | 85 ± 4 | **87 ± 7** |
| 80 ms, 1 % loss | 3.1 | 3.3 ± 1.1 | **1.2 ± 0.2** | 356 ± 249 | **55 ± 0** | 182 ± 46 | **92 ± 3** |
| 80 ms, 2 % loss | 10.5 | 6.0 ± 3.7 | **2.9 ± 0.6** | 554 ± 424 | **105 ± 34** | 304 ± 133 | **130 ± 8** |
| 80 ms, 2 % loss in bursts of 3 | 8.0 | 7.9 ± 6.0 | **11.0 ± 5.5** | 1117 ± 972 | **1852 ± 1140** | 682 ± 729 | **1455 ± 1087** |
| 80 ms, 5 % loss | 34 | 25.3 ± 12.3 | **4.8 ± 1.3** | 2392 ± 1652 | **331 ± 205** | 1021 ± 592 | **218 ± 48** |
| 220 ms round trip | 0 | 0.0 ± 0.0 | **1.4 ± 1.5** | 0 ± 0 | **43 ± 44** | 151 ± 4 | **173 ± 16** |

"Past newest" is the share of frames drawn beyond the newest snapshot received; "longest" is the longest such stretch. All steps:
[`ladder-old.json`](../research/transport-lab/phase0/results/ladder-old.json),
[`ladder-current.json`](../research/transport-lab/phase0/results/ladder-current.json).

- **The old finding reproduces.** The rerun is within the spread of the published figures.
- **The current server is much better at 1 to 5 % random loss.** With 2 % loss in bursts, three runs a side cannot tell the two apart
  (7.9 ± 6.0 against 11.0 ± 5.5). *Hypothesis:* part of the old collapse was TCP's
  congestion window running short, since uncompressed snapshots took two packets each, and not only one lost packet holding up the
  rest.
- **At 220 ms with nothing lost**, the current server gave 1.2, 3.0 and 0 % in its three runs; the old one gave 0 in all three. In the
  two affected runs the server had cut its rate for one or two players, to one snapshot every 8 to 12 ticks instead of every 2.
  *Hypothesis:* the policy takes a change in round trip for a queue. It is worth a look whatever happens with transports.
- Observed loss was within 0.5 points of the setting on average in every loss step (bursts came out low, at 1.4 to 2.2 % per run for 2 %).

**Consequences.** Every practical comparison must be made against the current server, not the published ladder. And with this much
spread, a handful of runs cannot separate two transports: in the three clean runs of an earlier five, 1 % loss gave 4.0 ± 1.7 % of frames
past the newest snapshot, so seeing a 2-point difference takes about 11 runs a side.

*Limits.* Three runs a side. The bots react to what they see, so each run is a different game. One planned run failed before
starting (a browser from the previous run had not closed) and was repeated; steps the lab marked as disturbed by the machine are
left out (one step on each side). Light work (editing, small scripts) ran on the machine during three of the runs.

## Can the lab carry all four protocols?

One server process in the lab's namespace sent 30 numbered messages a second for 15 s on each channel. **This shows that the paths work.
It does not rank the protocols:** one library each, default settings, a single run.

40 ms ± 4 ms each way, 5 % loss, 320-byte messages, Node client:

| Channel | Delivered | Delay p50 / p99 (ms) | Longest gap (ms) | Netem dropped, to client |
| --- | ---: | ---: | ---: | ---: |
| WebSocket (TCP) | 100 % | 42.8 / 451 | 478 | 7.2 % |
| WebTransport, one stream (QUIC) | 100 % | 42.3 / 163 | 251 | 5.0 % (shared) |
| WebTransport datagrams (QUIC) | 94.0 % | 41.1 / 44.7 | 104 | 5.0 % (shared) |
| Data channel, reliable ordered (SCTP) | 100 % | 42.2 / 252 | 248 | 4.4 % (shared) |
| Data channel, no retransmission (SCTP) | 95.3 % | 41.3 / 44.3 | 72 | 4.4 % (shared) |
| UDP | 94.2 % | 40.2 / 44.3 | 135 | 5.8 % |

Headless Chromium 156 on Linux, straight to the server over the same impaired links: WebSocket 100 %, WebTransport datagrams 94.2 %,
data channel without retransmission 95.6 % delivered. On a clean link every channel delivered everything, p99 at most 1.2 ms.

What this taught, for the design:

- **The lab's plain `http://` pages have no WebTransport.** It exists only in a secure context. A page on `localhost` counts as one,
  and the server's certificate can be named by its hash.
- **A data channel can escape the impairment.** Left alone, ICE offers every address in the namespace, including the control link,
  which is never impaired. Both ends must be pinned, and the chosen path checked in every run.
- **Datagrams have a hard limit** (1 211 bytes here). At 1 700 bytes *none* of the WebTransport datagrams arrived; the probe did not
  record whether the write reported an error. Data channels and UDP split large messages, and delivered 91.6 % and 89.6 %: losing either part
  loses the message.
- **Unreliable is not unqueued.** At 1 700 bytes the data channel that never retransmits still had a p99 delay of 203 ms, against 44 ms
  for UDP. *Hypothesis:* its congestion window. The design records windows for this reason.

## What happens to the game without ordered, reliable delivery

The real server and one real client on a simulated clock, 50 ms each way, five seeds of 120 s. Deterministic. Corrections are those of
the player's own ship.

| Channel | Corrections /min | Over 20 px /min | Largest (px) |
| --- | ---: | ---: | ---: |
| In order, nothing lost | 0.1 | 0 | 0.6 |
| 10 % of snapshots lost | 0.1 | 0 | 0.6 |
| **5 % of snapshots overtaken by the next** | **163** | **33** | **82** |
| The same, late ones dropped before the client | 0.1 | 0 | 0.6 |
| **2 % of input messages lost** | **36** | **7.0** | **58** |
| The same, each message repeating the 3 before it | 2.1 | 0 | 7.5 |
| 10 % of input messages lost, repeating 3 | 11.8 | 0.6 | 56 |

- **Late snapshots.** `OnlineGame` reconciles against any snapshot it is handed; only the interpolation buffer rejects old ones. Over
  TCP none is ever late.
- **Lost inputs.** The server skips commands it has already seen, so repeats are safe, but nothing makes up for one that never comes.
- **Lost snapshots alone hardly matter**: the interpolation delay hides them (at most 0.09 % of frames past the newest snapshot at
  10 % loss). This is independent loss of single messages; bursts were not tested here.

An adapter that drops late snapshots and repeats inputs deals with the first two, with no change to production.

## Snapshot size

The shipped compression averages 317 bytes a snapshot but needs every earlier one, in order. Encodings that stand alone, over four
seeds of 180 s with four players (21 496 snapshots), against a limit of about 1 200 bytes:

| Encoding | Mean | p99 | Largest | Over 1 200 B |
| --- | ---: | ---: | ---: | ---: |
| JSON | 1 642–1 720 | 2 260–2 646 | 4 151 | 97.6–99.6 % |
| JSON, compressed alone | 774–806 | 986–1 203 | 1 431 | 0.02–1.0 % |
| **JSON, compressed with a fixed dictionary** | **378–409** | **601–786** | **1 043** | **0** |
| Binary, estimated (no decoder written) | 399–426 | 648–750 | 2 384 | 0–0.06 % |

Ranges are across seeds. The dictionary was built from a seed not measured. So the lab codec can be the JSON the game has now plus a
dictionary, about 25 % larger than what ships. A browser needs a JavaScript inflater for it, which is to be checked in Phase 1.

## Candidates

| Candidate | Verdict | Server library | Main concern |
| --- | --- | --- | --- |
| **WebSocket**, current and several sockets | **include** | `ws` | none; several sockets is the cheapest possible improvement |
| **WebTransport** (streams, datagrams, mixed) | **include** | `@fails-components/webtransport` 1.6.14 (Google's QUICHE) | `node:quic` has no WebTransport; one maintained Node option; congestion control cannot be chosen |
| **WebRTC data channels** | **include** | `node-datachannel` 0.33.7 (libdatachannel) | signalling and ICE; its SCTP congestion control dates from 1999 (RFC 2581), though others can be set |
| **Native UDP** | **include as a reference** | Node `dgram` | no browser can use it; everything TCP gives must be written |
| Second QUIC and SCTP implementations | **synthetic tests only** | `webtransport-go` 0.14.0, `pion/webrtc` 4.2.30 | tell a library's faults from a protocol's |
| ENet | leave out | npm `enet` is from 2022 | the same delivery choices as our UDP reference |
| Native QUIC client | leave out | | the headless WebTransport client already is one |
| `rwebtransport`, `werift`, `geckos.io` | leave out | | too young, or a second library where one is enough |

## Compatibility and hosting

From MDN's compatibility data, WebKit's announcement and the projects' own pages, read 23 December 2026. **Nothing here was tested on a phone.**

| | WebSocket | WebTransport | Data channels |
| --- | --- | --- | --- |
| Chrome, Edge, Android | yes | 97 | yes |
| Firefox | yes | 114 | yes |
| Safari, iOS | yes | 26.4 (March 2026) | yes |
| Android app (WebView) | yes | 97 | expected; to be checked |
| Networks that block UDP | works | no in HTTP/3 form | only through a TURN server over TCP |
| Behind Caddy | yes | **no** (request closed as not planned, left to the community) | not proxied; needs its own UDP port |
| Standard | RFC 6455 | draft 17, in last call, not yet an RFC | RFC 8831 |

- **WebTransport needs WebSocket behind it** for older Safari, networks without UDP, and failures. It would be a second path to run,
  never a replacement.
- **It would have to bypass the proxy**: its own UDP port, its own certificate and renewal, and its own handling of client addresses
  and limits. One vendor's post says only Envoy proxies it; I did not verify that for each proxy.
- **Congestion control applies to datagrams too** (RFC 9221). The earlier note that "an outage would end when the link does" with
  datagrams is therefore a hypothesis: QUIC also backs off while nothing is acknowledged.

Public comparisons of these transports exist, but their figures conflict and mostly do not state delivery semantics or congestion control.
None is used as evidence. One relevant paper (AINTEC '26, "Where Does WebTransport Fit?") could not be opened.

## Gaps

What has to exist before the first comparison, in the order the design builds it:

1. A headless client that runs the real `OnlineGame` over a real socket. In some steps the browser lab lost most runs to pauses
   of its own.
2. Adapters at both ends, the codec, and the shared correctness suite.
3. Recorded inputs, so that isolating runs do not depend on what a bot saw.
4. Validation of impairment for UDP and QUIC, and per-run checks of the kernel's drop counters.
5. A results format and run-level statistics.
6. Helper changes for time-based bursts, duplication and reordering. These run as root and need the owner's agreement.
7. Durable raw data. All 118 MB of earlier packet-lab reports exist only in an ignored folder on one machine.

## Risks to the experiment

- **Congestion control stands in for the transport.** TCP here is CUBIC, SCTP is RFC 2581, QUIC is whatever QUICHE picks. Comparisons
  within one transport do not have this problem and carry the main conclusions.
- **One machine plays every part**: server, clients, network and load generator share a processor with fast and slow cores.
- **Emulated loss is not a mobile network.** netem's bursts advance per packet, so a sender with fewer packets sees longer ones.
- **Little may be left to gain.** With the current server, random loss up to 1 % costs about 1 % of frames. Stopping early with "keep
  WebSocket" is a possible and useful outcome.

## Repeating this

From `phaser-asteroids`, in WSL with the packet lab installed (`lab/packet/install.sh`). Results are written to
[`research/transport-lab/phase0/results/`](../research/transport-lab/phase0/results/).

```bash
# Baseline, about 6 minutes a run, nothing else running. Old settings: --outbound legacy --deflate off
bash lab/packet/run.sh --run-tours release-ladder-packet --outbound fresh --deflate on
node research/transport-lab/phase0/variance.mjs lab/results/<report>... --json

# Four protocols and a real browser over impaired links, about 2 minutes
bash research/transport-lab/phase0/impairment-probe.sh

# Lost and late messages; snapshot sizes (no network, any system)
npx vite build --config research/transport-lab/phase0/vite.config.ts
node dist-lab/transport-phase0/delivery-check.js
node dist-lab/transport-phase0/snapshot-size.js
```
