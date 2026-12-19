# Packet lab: real packet impairment, and how it compares

The network lab ([multiplayer-lab.md](multiplayer-lab.md)) impairs the game's traffic in two ways it controls itself: whole
WebSocket messages (`message`) and TCP bytes (`stream`). Neither can lose a packet, so neither shows what TCP does about loss:
retransmission, head-of-line blocking, congestion control, retransmission timeouts. The packet lab runs the same lab, server and
browser clients with every player's traffic crossing a real Linux link, where `netem` delays, drops, limits and holds back
individual packets. The prediction and interpolation code under test is unchanged.

This page describes the setup and its security model, what was checked before any game was measured, and what the three layers
show side by side under the release tours.

## Results

Measured on 2026-12-17 (stress tour rerun on 2026-12-19) with the default prediction (`bounded`, `catchup` inputs) and interpolation (`hybrid`), four bot clients,
25 to 30 s a step. Every number below is a mean over clean runs (one to five per step; how many is in the
[pooled tables](multiplayer-packet-lab-results.md)), read against the noise floor in [Noise](#noise).

1. **Delay alone is not what hurts.** Up to 220 ms round trip with a few ms of jitter, every layer stays at the clean figures: no
   underruns, under one correction a minute, the others drawn about 105 ms behind. Prediction hides the delay for the local ship.
2. **Real packet loss is the main problem, and only the packet layer shows it.** Over TCP a lost segment holds back every
   snapshot behind it until the retransmission arrives, so the other ships and the asteroids freeze and then jump:

   | 80 ms round trip plus | underrun frames | longest underrun | other ships' jumps | others drawn (p50) |
   | --- | ---: | ---: | ---: | ---: |
   | nothing | 0 % | 0 ms | 0 /min | 102 ms |
   | 0.5 % packet loss | 0.9 % | 54 ms | 0 /min | 107 ms |
   | 1 % | 3.1 % | 330 to 490 ms | 10 /min | 112 ms |
   | 2 % | 10.5 % | 705 ms | 14 /min | 165 ms |
   | 2 %, in bursts of 3 | 8.0 % | 840 ms | 10 /min | 144 ms |
   | 5 % | 34 % | 3.4 s | 47 /min | 271 ms |

   The message layer, set to the same loss, shows the opposite damage: no freezes at all, but 7 to 55 corrections a minute of the
   local ship, because it throws inputs away for good where TCP only delays them. The stream layer cannot lose anything. For a
   game on TCP, loss experiments at the application layers are not a stand-in for packet loss (see
   [Configured and observed impairment](#configured-and-observed-impairment)).
3. **Jitter of 30 ms is noticeable at every layer**, and the layers agree: 7 to 11 corrections a minute and 3 to 5 jumps of other
   ships a minute. 15 ms is not.
4. **Realistic profiles.** Healthy home Wi-Fi, good 4G (0.3 % loss) and a far server (150 ms) stay close to clean. A busy
   evening on home Wi-Fi (1 % loss in bursts, 15 ms jitter), 4G on the move and a congested shared line are noticeably worse at
   the packet layer only: 3.4 to 4.6 % underrun frames, freezes of 0.4 to 0.6 s, 9 to 13 jumps a minute. The application layers
   rate the same profiles as nearly clean.
5. **Dropouts cost more than their length at the packet layer.** A 3 s dropout froze the others for about 3.6 s (message layer
   2.4 s, stream 2.2 s): after the link returns, TCP waits out its backed-off retransmission timer. Two 1 s dropouts froze them for
   1.0 to 1.6 s each (message 1.0 s, stream 0.25 s). A 5 s outage froze them for 7.4 to 8.4 s at the packet layer and 4.9 to
   5.0 s at the others.
6. **Below the game's bandwidth, play collapses and does not come back when the link does.** The game sends each player about
   465 kbit/s (30 snapshots a second of about 1.9 KB). When TCP cannot carry that, because of heavy loss (5 to 10 %) or a slow
   link, the server keeps writing and the snapshots queue in its socket's send buffer. TCP's own round trip stays at the link's
   (88 ms at 10 % loss) while snapshots arrive 3 to 13 s old. In the stress tour, the step after "Barely usable" is a clean
   500 ms link, yet it began with an underrun of 19 to 38 s while the backlog drained. With the fixed probe (2026-12-19 rerun),
   the others froze for the whole 30 s of "Barely usable" and of "Bandwidth below the game's need" (longest underrun 25 to 30 s,
   at every layer for the bandwidth step), and for up to 19 s at 10 % loss. The message and stream layers show "Barely usable" as
   playable (under 1.2 % underruns). This was the server's send policy, outside the prediction and interpolation code.

   **Since fixed** ([multiplayer-congestion.md](multiplayer-congestion.md)): the server now sends each client only the newest
   snapshot its link can carry, paced by the client's acknowledgements, and compresses snapshots (about 100 kbit/s instead of
   465). Rerun at the packet layer on 2026-12-19, the 300 kbit/s step is clean (snapshot age p95 95 ms, against 12.7 s), "Barely
   usable" is bounded (1.8 s against 21 s, longest underrun 4.9 s against 29 s), and every recovery from a bandwidth or loss limit is
   fresh within about 0.5 s where the old server took 2 to 17 s, or never recovered in the cumulative tour. Loss and outages
   still cost what TCP makes them cost: recovery after an outage is bound by TCP's retransmission timer, not the send policy.

### Release thresholds

A step is **noticeably worse** than a clean link when, at the packet layer, any of these holds. The thresholds are set well above
the noise floor (the second column) and at or below what a player would notice:

| Measure | Clean link and noise floor | Noticeably worse |
| --- | --- | --- |
| underrun frames (others drawn past the newest snapshot) | 0 to 0.1 % | over 1 % |
| longest underrun | 0 to 22 ms | 150 ms or more |
| visible jumps of other ships | 0 /min | over 2 /min |
| corrections of the local ship | 0 /min | over 6 /min, or any over 20 px |
| controls held by bounded prediction | 0 % | over 1 % |
| others drawn behind the server (p50) | 102 to 106 ms | over 150 ms |

Applied to the results:

- **Fine**: round trips up to 220 ms with jitter up to 15 ms; packet loss up to about 0.5 %; healthy Wi-Fi, good 4G, a far server.
- **Noticeably worse** from about **1 % packet loss** (random or in bursts), from **30 ms of jitter**, on busy Wi-Fi, 4G on the
  move and a congested line, and with any dropout (the freeze lasts the dropout and then some).
- **Unplayable** from about **5 % packet loss** and, before the outbound change, below about **470 kbit/s** of downstream
  throughput and for some time after either, until the server's backlog drained. With it the game fits about 100 kbit/s, degrades
  to fewer updates below that (bounded age, about 0.6 s at 48 kbit/s) and recovers within about half a second.

For a release, the largest gains are in that order: loss handling over TCP (a datagram transport, see
[Future transports](#future-transports), avoids head-of-line blocking outright), then jitter. The server's send backlog, second in that list before, is done
([multiplayer-congestion.md](multiplayer-congestion.md)).

### Caveats

- The client's TCP is Linux's (in the relay), not Chrome's on Windows; Windows' minimum retransmission timeout is longer (300 ms
  against 200 ms), so freezes after loss and dropouts would be somewhat longer for Windows players.
- netem's `rate` counts link-layer bytes, and its queue holds 1 000 packets: under a bandwidth cap the queue adds seconds of delay
  rather than dropping, as many home routers do.
- Few runs per step: some rows rest on one clean run (0.5 % and 2 % packet loss in the ladder, the congested line, 1 s dropouts).
  Runs before 19:28 UTC used the older DISTURBED rule; the pooled page lists which reports are in.
- The stress tour of these results ran its steps back to back, so at the packet layer "Half-second round trip" inherited the
  backlog of "Barely usable". The tour now puts a 40 s recovery step on a clean link after every impairment, so each one starts
  clean and its recovery is measured; cumulative degradation has its own tour, `release-recovery`.
- The game's RTT figure under jitter is not monotonic in the setting (15 ms gave 123 ms, 30 ms gave 102 ms, at every layer);
  judge jitter by snapshot gaps and outcomes.
- Longest underrun for outages and collapsed links comes from run 6 and the 2026-12-19 stress rerun only: earlier reports
  recorded 0 for an underrun cut short by a reconnect or still going when the step ended (fixed in `lab/web/probe.ts`), so the
  pooled means in those rows understate it.
- Four bot clients on one machine with one shared browser; human play, other browsers and other machines are not covered.

## Running it

Once, as root in WSL (Ubuntu 24.04 here), to install the helper and its single sudo rule:

```bash
wsl.exe -u root -e bash lab/packet/install.sh <linux user>      # --uninstall removes it again
```

Then, from Windows or inside WSL:

```bash
npm run lab:packet                                      # interactive, as npm run lab
npm run lab:packet -- --run-tours release-ladder-packet release-ladder-message release-ladder-stream
node lab/packet/summarize.mjs --compact lab/results/<run>-release-ladder-* ... --out comparison.md
python3 lab/packet/validate.py [--quick]                # in WSL: re-check the helper and netem (about 4 min)
npm run lab:packet -- --run-tours release-recovery-packet --outbound legacy --deflate off   # the old server, for comparison
node lab/packet/summarize.mjs --congestion lab/results/<run>-release-recovery-packet-* ... --out congestion.md
npm run lab:packet -- --run-tours combat-fairness       # versus duels, without and with lag compensation (multiplayer-combat.md)
```

Packet-layer tours connect each player's link straight to the game server (direct mode): the lab's stream proxy hands the
accepted socket to the server's HTTP listener, so the impaired TCP connection ends in the game server's own socket and its send
buffer and `bufferedAmount` are the ones the server sees. `--proxied` keeps the relays of the other layers in between (they
buffer on their own and hide congestion from the server). `--outbound legacy|fresh` and `--deflate on|off` choose the server's
send policy and compression; reports carry them in their names (`-legacy`, `-nodeflate`, `-proxied`).

It needs a Linux Node 22 or later inside WSL (a user-local install under `~/.local/opt` is found), `npm run lab:build` done, and
Chrome on Windows. In the packet lab, tours run in a visible window unless `--headless` is given: headless Chrome on Windows
froze every page at once for 0.2 to 1.4 s at a time, in this lab and in the ordinary one, and a shown window does not (see
[Noise](#noise)).

The lab commands gain a layer and a command:

| Command | Does |
| --- | --- |
| `net <target> [up\|down] packet key=value…` | `latency`, `jitter`, `loss`, `bw` and `burst=<mean packets lost in a row>` applied by netem to that player's link |
| `blackout <target> <seconds>` | every packet lost, both ways, for that long: the connection stays open and TCP backs off, as on a dead Wi-Fi link |

The release tours come in three variants each, one per layer (`release-ladder-packet`, `-message`, `-stream`). A step's line is
written once with a `{layer}` placeholder; `{outage}` becomes `blackout` at the packet layer and `stall` at the others. Settings a
layer cannot make are left out and the report says so: the stream layer cannot lose anything, the message layer has no bursts.

## How it is built

```text
 Windows                       WSL distro (root namespace)                       namespace hhlab
 ─────────                     ───────────────────────────                       ───────────────
 Chrome  ──TCP──>  eth0 IP:9101 ─ edge relay (Node, user) ─ hhl-p1h ══ veth ══ hhl-p1n ─ lab proxies, game server, lab hub
   (4 game clients,  eth0 IP:9102 ─            "           ─ hhl-p2h ══ veth ══ hhl-p2n        (Node, as the user)
    1 page)          ...                                     ...
                     eth0 IP:8899 ─            "           ─ hhl-c0h ══ veth ══ hhl-c0n   control link: hub, lab channel,
                                                                                           server view; never impaired
   impairment:  down (server → client): hhl-pNh ingress → IFB hhl-pNd → netem
                up   (client → server): hhl-pNn ingress → IFB hhl-pNu → netem
```

- One namespace, `hhlab`, and a veth pair per player (`10.231.N.1` outside, `10.231.N.2` inside, a /30 each) plus one control
  pair. IPv6 is off on the lab links. MTU 1500.
- The lab runs inside the namespace, bound to those addresses only, never to `0.0.0.0`. Each player's proxy listens on its own
  link, so a player's traffic crosses only its own veth.
- The **edge relay** (`lab/packet/edge.mjs`, unprivileged) carries Windows' connections from the WSL eth0 address into the
  namespace, one mapping per port. Chrome reaches each client page under its own name (`hh-p1.test` …) through
  `--host-resolver-rules`, so the four pages are still separate origins. Windows' own localhost forwarding is not used: it stopped
  forwarding port 8899 during development, probably because the same ports were bound in two namespaces.
- **The client's TCP is Linux's, in the relay, not Chrome's.** The impaired hop is relay ↔ lab; Chrome ↔ relay is a clean hop of
  well under a millisecond. Retransmission, congestion control and timeouts on the impaired hop are those of Linux 6.18 with
  CUBIC on both ends, which is also what a Linux server would use. Chrome on Windows would retransmit with Windows' TCP; the
  difference is in details such as the minimum timeout (Linux 200 ms, Windows 300 ms).
- The **lab channel** (clock, measurements, commands) and the server view use the control link, which is never impaired.
- In **direct mode** (packet tours by default) nothing in the namespace sits between a player's link and the game server, and the
  lab reads the server socket's kernel queue (`ss`: send queue, not yet sent) and netem's backlog once a second for the report.
  A step's netem settings are applied as one change (`Network.transaction`), so a step never passes through a half-set link.

### Why impairment is applied where packets arrive

Linux builds TCP's outgoing packets as GSO super-packets of up to 64 KiB and cuts them to wire size as late as it can. Turning
TSO and GSO off on a device only moves that cut to just before the driver: **after** the qdisc. Measured with a 16 MiB bulk
transfer at 1 % configured loss, with offloads off:

| netem placed | segments seen by netem | dropped | of segments | largest frame on the wire |
| --- | ---: | ---: | ---: | ---: |
| on the sender's egress (as `lab/netem.sh` does) | 11 592 | 4 | 0.03 % | 1 514 B |
| on the receiver's ingress, via IFB (this lab) | 11 593 | 124 | 1.07 % | 1 514 B |
| on the receiver's ingress, offloads **on** | 11 597 | 3 | 0.03 % | 65 226 B |

Egress netem drew its 1 % per super-packet: up to 45 wire packets lost as one, about 30 times less often. On ingress, after the veth
has delivered wire-sized packets (GRO off), each packet is drawn on its own. netem's own packet counter counts segments either
way, which is why it cannot reveal this; the capture tool (`hh-netlab capture`, sizes only) and the drop counter do.

So the lab switches `tso gso gro tx-udp-segmentation rx-gro-list rx-udp-gro-forwarding` off on every lab interface and IFB, and
applies netem on an IFB fed by the receiving end's ingress. The same placement suits UDP: a datagram arrives as one packet
whatever the sender's offloads did. `hh-netlab status` and every report's `network` line say which offloads are on.

`lab/netem.sh` (egress netem on `lo`, MTU 65 536, offloads on) is affected in the same way: its loss is per write, not per
packet. It is kept for quick use on a plain Linux machine, with a warning; the packet lab replaces it for measurement.

### What netem is asked to do

| Setting | netem | Notes |
| --- | --- | --- |
| `latency=L jitter=J` | `delay Lms Jms` (uniform) | **in order** by default: netem would otherwise reorder by send time. A `rate 10gbit` keeps order at a cost of about 1 µs a packet. Keeping order makes packets wait behind late ones, so the mean delay is above `L`: ±20 ms gives a mean of 50.5 ms, not 40 |
| `loss=P` | `loss random P%` | per packet |
| `loss=P burst=B` | `loss gemodel p r 100% 0%` | a simple Gilbert model: bursts of mean `B` packets, long-run loss `P` |
| `bw=K` | `rate Kkbit` | counts link-layer bytes, so TCP/IP and Ethernet headers are included |
| (queue) | `limit 1000` | packets; deep enough to add delay rather than drop under `bw`, which is what most home routers do |

Up (client → server) and down (server → client) are separate qdiscs, so `net p2 down …` impairs only what P2 receives.

### Security model

The lab itself never runs as root. One root-owned script, `/usr/local/sbin/hh-netlab`, is the only command the user may run
through sudo (`NOPASSWD`, that path only, checked with `visudo`).

- **Scope.** It manages one namespace (`hhlab`), the veths named `hhl-c0h`…`hhl-p4n` and the IFBs `hhl-pNu`/`hhl-pNd`, and
  nothing else: no forwarding, NAT, firewall rules or routes outside the namespace, no other interface. `up` refuses to start if
  `10.231.0.0/16` is already used by an interface that is not its own.
- **Arguments.** Every argument is checked against a fixed list or a numeric range (delay 0–10 000 ms, loss 0–100 with up to
  three decimals, rate up to 10 Gbit/s, capture 1–60 s, links by name only). Settings may not repeat. `PATH` and the locale are
  fixed. Nothing is passed to a shell.
- **exec.** `hh-netlab exec -- <command>` runs a command inside the namespace **as the user who called sudo**, with every
  capability dropped (`setpriv --reuid --regid --init-groups --inh-caps=-all`). It refuses if `SUDO_UID` is missing or 0.
- **Capture** reports packet sizes, counts and TCP sequence-derived retransmissions only. It does not print addresses or
  contents.
- **Cleanup.** Mutating commands take a lock and are logged (`logger -t hh-netlab`). `up` repairs whatever an interrupted run
  left: a half-made pair, stale addresses, leftover netem. `down` ends every process in the namespace, deletes it and every lab
  interface, and can be repeated. The run script (`lab/packet/run.sh`) calls `down` on exit, on Ctrl-C and on a closed terminal,
  stops the Chrome it started (by a run-specific profile prefix), and refuses to start while processes from another run are still
  in the namespace.

### Checked before measuring

`lab/packet/validate.py` checks the helper and netem with a probe of its own (UDP and TCP, a shared monotonic clock), not the
game. All 16 checks pass (report `lab/results/2026-12-17T17-04-44Z-packet-validation`):

| Check | Configured | Observed |
| --- | --- | --- |
| granularity, offloads off | 1 % loss, bulk TCP | 1.07 % of segments dropped; no frame over 1 514 B; 124 drops, 124 retransmissions captured |
| granularity, offloads on (control) | same | 0.03 %; frames up to 65 226 B: the check can tell the two apart |
| delay | 40 ms one way | p50 40.13 ms up, 40.11 ms down; p99 40.3 ms |
| jitter, in order | 40 ± 20 ms | 0 of 6 001 reordered; p50 51.0, mean 50.5, max 60.5 ms |
| jitter, reordering allowed | 40 ± 20 ms | 4 301 of 6 001 reordered; mean 40.4 ms |
| random loss | 2 % | 1.76 % of 20 001 (within 4σ), mean burst 1.02 |
| bursty loss | 2 %, bursts of 3 | 2.00 % of 30 001, mean burst 3.15, longest 18 |
| rate | 2 000 kbit/s | 1 915 kbit/s goodput each way (1 913 expected after headers) |
| direction | p1 up only | up p50 50.2 ms, down 0.13 ms |
| isolation | p2 impaired | p1 unaffected (p50 0.1 ms, nothing lost); p2 5.0 % lost |
| arguments | 17 malformed calls | 17 refused, nothing changed |
| exec | as the caller | uid 1000, effective capabilities 0 |
| interrupted run | stray netem, then `up` | every link clean |
| `down` | with a stray process inside | process ended, namespace and links gone, repeatable, nothing outside changed |

## Configured and observed impairment

Two runs with "the same" setting at two layers are equal in **configuration**, not necessarily in what the link did. Each step
of a report therefore carries both:

- **configured**: the step's settings line, as in every lab report;
- **observed**, at the application: the game's own RTT (mean and p95), the gap between snapshot arrivals (p95, p99, largest) and
  messages lost;
- **observed**, in the kernel (packet layer only): netem's drops against packets per direction, TCP retransmissions against
  segments sent, and TCP's smoothed RTT and retransmission timeout, read with `ss` every 2 s.

The difference matters most for loss. A snapshot is about 1.9 KB, two TCP segments, so 2 % packet loss touches about 4 % of
snapshots; the message layer's 2 % drops 2 % of snapshots outright, and no later snapshot is delayed by it. At the packet layer
nothing is ever missing; a lost segment holds back everything behind it until the retransmission arrives, at least one RTT later
and sometimes a timeout later. The results below compare layers on what was observed, and say where configuration and observation
part.

### What the release tours observed

Configuration and observation agree where the settings act directly on packets:

| Configured | packet layer observed | message layer observed | stream layer observed |
| --- | --- | --- | --- |
| 80 ms round trip | 81 ms game RTT | 74 ms | 74 ms |
| 1 % loss | 0.99 % of packets dropped, 0.99 % retransmitted | 35 messages lost a minute | nothing lost (cannot) |
| 2 % loss | 2.14 % dropped, 2.26 % retransmitted | 70 a minute | nothing lost |
| 2 % loss in bursts of 3 | 2.10 % dropped | 72 a minute, single | nothing lost |
| 5 % loss | 5.06 % dropped, 5.63 % retransmitted | 172 a minute | nothing lost |

They part in what the loss does to the game. At 1 % configured loss the snapshot gap p99 was 133 ms at the packet layer, 56 ms at
the message layer and 41 ms at the stream layer; at 5 %, 167, 71 and 40 ms, and at the packet layer the game's RTT rose to
506 ms while the configured delay was 80. Retransmissions above drops (5.63 against 5.06 %) are TCP resending segments whose
acknowledgement was itself late or lost.

So two layers with the same configuration are not the same experiment. Compare them on the observed columns (gap p99 and max,
RTT, lost or retransmitted), and on outcomes only between steps whose observed impairment is alike. The full per-step tables, all
three tours at all three layers, are on the [pooled results page](multiplayer-packet-lab-results.md).

## Noise

The first packet-lab runs showed snapshot gaps of 150 to 1 400 ms on every client at the same moment, on a clean link. A probe
running alongside on the same path never saw more than 7 ms, and the ordinary Windows lab showed the same pauses, so they came
from the browser: headless Chrome on Windows. In a shown window, on a quiet machine, a clean six-step floor had no pause at all,
the largest browser delay 7 ms and the largest snapshot gap 41 ms. The packet lab therefore measures in a shown window, started
behind every other window without taking the keyboard (`lab/server/browser.ts`), and covered windows keep drawing.

A busy machine still pauses the browser, or the relay, for 0.1 to 1.5 s now and then; with other heavy work running in WSL most
steps had at least one. Every page records the arrival of the lab's clock message, sent every 50 ms over the never-impaired
control link (which crosses the same relay, virtual switch and browser as the game). A message 60 ms or more late marks a
pause, and the samples around it (about 1.5 s) are left out of that page's figures; a step is **DISTURBED**, and left out of the
comparison, when more than a quarter of a page's samples went that way. With this rule a floor run on the busy machine kept all
six steps (at most 12 % left out), with snapshot gaps up to 120 ms and underruns up to 22 ms remaining: that is the noise
floor the results below are read against. A page that was hidden (minimized) is caught the same way, and so is one that stops
drawing while still "visible" (a locked or sleeping screen): a page that drew under a quarter of its frames makes the step
DISTURBED.

More was censored in steps with loss and outages than in clean ones, which could have meant the conditions themselves made the
browser pause, so that censoring removed exactly the worst moments. The `censor-check` tour tests that: only P1's link is
impaired (5 % loss, bursts, 30 ms jitter, a 5 s outage), the other three are clean. The pauses hit all four pages alike (each
page's measured frames within 5 % of the others in every step), and the clean step was the most censored one in the
packet-layer run. The pauses come from the machine, not the condition, and leaving them out does not hide the condition's
effect.

Two lab faults were found and fixed while measuring: a browser that outlived its tour reconnected to the next tour's server and
took duplicate seats (the lab now stops any browser of the run before starting the next, and checks that a closed one is gone),
and an edge relay waiting on those connections stopped the run's cleanup (it now closes them itself; cleanup runs every step
whatever fails).

## Future transports

Nothing in the impairment path is specific to TCP: netem sits on IFBs fed by each link's ingress and acts on whatever packets
arrive, the capture tool already counts UDP datagrams, and the probe has UDP sender and sink modes that measure loss, bursts,
reordering and one-way delay. What a UDP transport (WebTransport, WebRTC data channels, a native client) would need:

- the edge relay's `udp:` mapping (parsed, refused with "only tcp is implemented so far");
- for WebTransport, a certificate Chrome accepts for the lab hostname, and QUIC on the Windows side of the relay;
- for WebRTC, ICE pointed at the namespace addresses (no STUN needed on one machine);
- report columns for datagrams lost and reordered at the application, which TCP never shows.

`reorder=allow` already lets netem reorder, which only a datagram transport would expose.
