# Stall handling and recovery: before and after

Measured 2026-12-16 with the [network laboratory](multiplayer-lab.md), on the same machine and in the same way as the
[baseline](multiplayer-lab-baseline.md). Interpolation and prediction were not changed. How recovery works now is described in
[multiplayer.md](multiplayer.md#recovery).

## The fault

While a link is silent the client keeps producing about 30 input messages a second, and TCP delivers them all at once when it
returns. The server allowed a burst of 90 and 30 strikes, so roughly 4 s of backlog closed the connection with `1008`, which the
client treats as final. The player then came back as a second, new player while the old seat was still held.

## The change

| Where | What |
| --- | --- |
| Server rate limit | A connection silent for T seconds may deliver what the limit would have allowed over T. Inputs and pings only, capped, short-lived; the long-run rate is unchanged. Closing for rate now uses `4003`, not `1008`. |
| Server input queue | Still trimmed to the newest commands. A fire, laser or boost tap in a packet up to 250 ms late is now played once; anything older is dropped. |
| Client | Gives up a socket that is silent for 8 s, times out each attempt, keeps trying for 30 s, resumes from `4003` a limited number of times, and leaves the room cleanly when the seat is gone. |
| Seats | A late connection attempt cannot take a seat back from a newer one. Connecting by hand offers the stored token. |

## Results

"Before" is the code at `d5c79bd`. The `recovery` tour is compared with the recorded baseline. `stalls` and `combat` are new
tours, run on the old code first. Figures are for the affected player. Jumps per minute are **own** ship · **remote** ships ·
**world**. "Snap" is the largest single correction of the player's own ship.

| Step | Before: what happened | After: what happens | Starved % | Jumps/min before → after | Snap px |
| --- | --- | --- | --- | --- | --- |
| **recovery** | | | | | |
| Cut 3 s | resumed | resumed | 19 → 19 | 6·6·6 → 12·9·0 | 5 → 5 |
| Cut 10 s | resumed | resumed | 47 → 47 | 2·7·0 → 5·7·0 | 4 → 5 |
| Cut 20 s | seat expired, client gave up, name screen | seat expired, told so, online menu | 47 → 56 | 0·0·0 → 0·0·0 | 5 → 5 |
| Stall 2 s | same connection | same connection | 10 → 10 | 3·18·39 → 3·6·6 | 71 → 31 |
| Stall 5 s | **kicked, new seat** | same connection | 18 → 16 | 2·12·16 → 4·10·16 | 50 → 222 |
| **stalls** | | | | | |
| Stall 2 s | same connection | same connection | 11 → 11 | 0·10·7 → 7·10·0 | 19 → 90 |
| Stall 5 s | **kicked, duplicate** | same connection | 23 → 22 | 0·0·0 → 6·16·8 | 6 → 175 |
| Stall 10 s | **kicked, duplicate** | resumed on a new socket | 37 → 36 | 2·7·0 → 4·6·0 | 392 → 0 |
| Stall 20 s | closed as idle, resumed | resumed | 50 → 50 | 3·11·11 → 2·5·0 | 420 → 13 |
| Upload stalled 6 s | **kicked, duplicate** | same connection | 0 → 0 | 11·0·0 → 33·0·0 | 43 → 187 |
| Download stalled 10 s | same connection | resumed on a new socket | 38 → 38 | 0·12·7 → 2·7·0 | 451 → 0 |
| Five stalls in a row | **4 kicks, 6 new seats** | same seat, one reconnect | 41 → 38 | 4·16·24 → 4·13·8 | 60 → 202 |
| **combat** (versus) | | | | | |
| Stall 5 s | **kicked, duplicate** | same connection | 25 → 22 | 3·16·3 → 0·8·3 | 46 → 85 |
| Stall 10 s | **kicked, duplicate** | resumed on a new socket | 36 → 36 | 0·4·0 → 4·9·2 | 0 → 12 |
| Cut 3 s | resumed | resumed | 19 → 19 | 6·3·0 → 6·6·3 | 5 → 13 |
| Everyone stalled 5 s | **both still flying kicked**; the other two were already spectators | all four kept their ships | 20 to 22 → 20 | | |

Totals over the three tours:

| | Before | After |
| --- | ---: | ---: |
| Connections closed `rate limited` | 12 | 0 |
| Duplicate seats | every kick | 0 |
| New seats other than after the 20 s cut | every kick | 0 |
| Most inputs ever waiting at the server | 5 | 5 |

In versus, a player who was kicked rejoined as a spectator until the next round, which is why only two ships were left to kick in
the last step.

The "after" `stalls` tour was run twice; the second run is recorded because the first had one disturbed step. Neither had a kick,
a duplicate or a new seat. Full figures: `lab/baseline/{stalls,combat}.json` (before) and `lab/baseline/after-stall-fix/`.
Jump rates move by several a minute between runs, so most differences above are noise. After the 20 s cut, more frames count as
starved because the client now stays in the round while it keeps trying, instead of closing to the name screen.

## What got worse, or looks it

- **A larger snap after a stall.** The player now keeps their ship, so the client's prediction, which ran on through the stall
  with inputs the server never applied, is corrected in one step. Before, the kick threw the prediction away along with the seat.
- **Jumps during an upload stall** (11, then 55 and 33 a minute in two runs). Past 2 s the predictor keeps only the last 120
  unacknowledged ticks and replays that sliding window, so the ship jumps about while the player steers. A probe confirmed it:
  none in the first 2 s, then continuous. This is unchanged prediction code, and how much it shows depends on the steering.
- **A download-only stall over 8 s now reconnects.** Before, the player's inputs kept reaching the server while they could see
  nothing; now the ship drifts from the 8 s mark until the resume.

The first two are for the prediction work: stop predicting, or hold the ship, once snapshots or acknowledgements stop.
Both were taken up in [multiplayer-prediction.md](multiplayer-prediction.md): the client now holds the controls once its commands
stop reaching the server or snapshots stop, and the server waits for late commands instead of discarding them.

## What the lab does not show

- That old presses are not acted out, and late taps are: `multiplayer/tests/stall.test.ts` checks both.
- A real network. The lab's stalls hold bytes in a proxy. Packet loss with `lab/netem.sh`, a phone moving between Wi-Fi and
  mobile data, and an app suspended in the background have not been tried.
- The allowance covers total silence. A link that trickles and then floods is still rate limited, and now resumes.
