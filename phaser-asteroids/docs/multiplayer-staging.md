# Multiplayer staging deployment

How to run the multiplayer server for the four-player co-op beta, on a machine other people can reach. **Nothing here has been
provisioned or deployed.** The files are in [`deploy/multiplayer/`](../deploy/multiplayer): a `Dockerfile`, a
`docker-compose.yml` with Caddy for HTTPS, a `Caddyfile`, a systemd unit, and `mp.env.example`. The release audit that led to them
is [multiplayer-release.md](multiplayer-release.md); the playtest to run afterwards is
[multiplayer-playtest-checklist.md](multiplayer-playtest-checklist.md).

## What is being deployed

```text
 player's browser                       the staging machine
 (game page on https://…github.io)      ┌──────────────────────────────────────────────┐
        │  wss://mp-staging.example.com/mp  │  Caddy :443  (TLS, certificates, X-Forwarded-For) │
        └──────────────────────────────────▶│     │  ws:// 127.0.0.1:8790 (or the compose network) │
                                            │  node server.js   one process, one core, all rooms in memory │
                                            └──────────────────────────────────────────────┘
```

- **One process.** Every room, every game and every connection is in one Node process, on one core. There is no database and
  nothing on disk. A restart ends every game in progress (clients reconnect, are told their seat is gone, and go back to the
  online menu). There is no way to run two servers side by side for the same players.
- **The game page stays where it is** (GitHub Pages, static). It must be built with the server's address:
  `VITE_MP_URL=wss://mp-staging.example.com/mp npm run build`. A build without it hides ONLINE (the production default), and
  a build with it ignores `?mp=` in the URL (see "Security", below). Pages is HTTPS, so the socket **must** be `wss://`: a
  browser refuses `ws://` from an HTTPS page.
- **TLS is the proxy's job.** The Node server speaks plain WebSocket and should never be reachable directly from the internet.

## Hosting requirements

| | Minimum for the beta | Comfortable |
| --- | --- | --- |
| CPU | 1 shared vCPU | 2 vCPU (the proxy, the OS and zlib's helper threads then never compete with the 60 Hz tick) |
| Memory | 512 MB | 1–2 GB |
| Network | 10 Mbit/s up | any 100 Mbit/s+ link; traffic is about 36 MB per player-hour |
| Disk | 2 GB (OS, Docker image) | |
| OS / runtime | Linux x86-64 or arm64, Node 20 or newer (22 in the image) | |
| Ports | 443/tcp (and 80/tcp for certificates; 443/udp if HTTP/3 is wanted) | |
| Location | one region, close to most players | |
| Name | a DNS name pointing at the machine (Caddy needs one to get a certificate) | |

**Why one region matters.** The game plays well up to a round trip of about 140 ms ([the lab results](multiplayer-packet-lab-results.md))
and degrades beyond it, so a server on the other side of an ocean from some of the players will not suit them. Pick the region
where most players are.

### Estimated resources, measured

`npm run mp:load` runs N co-op rooms of four scripted players (flying, shooting and boosting at random, so rounds end and restart)
against the real server over real sockets, and reads the server's own `/health`. Figures from the development machine (Windows 11,
Node 26, load generator on the same machine, 30 s per run, `mp:load -- --rooms N`):

| rooms (players) | tick p50 | tick p99, worst of run | server CPU | memory (RSS) | per player, down | server, out |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 (4) | 0.19 ms | 2.2 ms | 4.8 % of a core | 82 MB | 11.7 KiB/s | 0.4 Mbit/s |
| 5 (20) | 0.62 ms | 6.0 ms | 13.7 % | 94 MB | 11.2 KiB/s | 1.8 Mbit/s |
| 10 (40) | 0.9 ms | 7.8 ms | 19.4 % | 114 MB | 9.9 KiB/s | 3.2 Mbit/s |
| 25 (100) | 1.8 ms | 13.0 ms | 54.9 % | 158 MB | 10.4 KiB/s | 8.5 Mbit/s |

The tick budget is 16.7 ms (60 Hz). Reading it: a room costs about 2 % of a core and about 1 MB per player on top of 70 MB for the
process; a player's upstream (inputs) is 1.7 KiB/s and downstream about 10 KiB/s, or 36 MB an hour. A four-player room for an hour
is about 150 MB of traffic out. **The beta (a handful of rooms) needs about a tenth of a small VM.** 25 rooms (100 players) is where
one core starts to run out of tick headroom (p99 13 of 16.7 ms), with the load generator taking CPU from it on the same machine;
that is the practical ceiling for one process, around 15 to 20 rooms for a comfortable margin. These are figures from a desktop
Windows machine, not from the staging VM: **repeat the measurement there** (below) before relying on them, especially on
burstable ("shared") vCPUs, which can be throttled.

Measure on the staging machine, from a second machine so the generator does not take the server's CPU:

```bash
node scripts/mp-load.mjs --url wss://mp-staging.example.com/mp --origin https://djblackett.github.io --rooms 5 --seconds 60
```

(This needs the checkout and `npm ci`; with `--url` it measures the wire and the tick through `/health`, and the CPU figure reads
"n/a" unless `/health` reports it, which it does.)

### Compression

Server-to-client frames use permessage-deflate (`MP_DEFLATE=0` turns it off). Three alternating runs at 10 rooms (40 players):

| | tick p50 | server CPU | per player, down | server, out |
| --- | ---: | ---: | ---: | ---: |
| deflate on (default) | 0.86–1.11 ms | 24.5–26.2 % | 10.0–10.6 KiB/s | 3.3–3.5 Mbit/s |
| deflate off | 1.68–1.94 ms | 14.1–16.1 % | 50.9–54.7 KiB/s | 16.7–17.9 Mbit/s |

Compression costs about 10 points of one core at 40 players (a quarter of a point per player) and cuts traffic by a factor of
5.2. It does not slow the tick: zlib runs on Node's helper threads, and the tick itself is *shorter* with it on (a smaller write).
On a one-vCPU machine those helper threads share the core with the tick, so compression is where a single core runs out first;
at the beta's size that does not matter, and the bandwidth saving is what a player on mobile data feels. Leave it on. The
resume token is never compressed (the welcome frame bypasses the shared compression context). Memory: about 100 KiB per
connection of zlib state, already in the figures above.

## Environment variables

All optional. Defaults are the beta's. A malformed number falls back to its default (it never becomes zero or `NaN`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `MP_ALLOWED_ORIGINS` | *(any)* | Comma-separated page origins allowed to open a socket, e.g. `https://djblackett.github.io,https://localhost`. **Set it.** The server logs a warning when it is empty. |
| `MP_TRUST_PROXY` | `0` | How many reverse proxies are in front. `1` behind Caddy, nginx or a platform proxy. The per-IP limit then reads each player's address from `X-Forwarded-For` instead of seeing the proxy's. |
| `MP_HOST`, `MP_PORT` | `0.0.0.0`, `8790` | Where it listens. Behind a proxy on the same host use `127.0.0.1`. |
| `MP_MAX_PLAYERS` | `4` | Seats per room (1–8). |
| `MP_VERSUS` | off | `1` offers versus rooms. Experimental; the beta runs without. Off: the lobby shows no mode choice, and a hand-made client asking for versus is refused (`mode_disabled`). |
| `MP_MAX_PER_IP` | `16` | Connections per player address. |
| `MP_MAX_ROOMS`, `MP_MAX_SESSIONS` | `200`, `1000` | Whole-server caps. |
| `MP_GRACE_SECONDS` | `15` | A dropped player's seat and ship are kept this long. |
| `MP_RESULTS_SECONDS` | `8` | The results screen between rounds. |
| `MP_STATS_SECONDS` | `60` | A one-line stats record in the log; `0` = off. |
| `MP_VERSION` | `dev` | Reported by `/health`: set it to the commit being deployed. |
| `MP_LOG` | on | `0` silences the log. Do not, in staging. |
| `MP_OUTBOUND`, `MP_DEFLATE`, `MP_LAG_COMP` | `fresh`, on, `rewind:250` | Netcode settings; leave alone ([congestion](multiplayer-congestion.md), [combat](multiplayer-combat.md)). `MP_LAG_COMP` only matters for versus. |
| `MP_BOTS`, `MP_BOTS_PER_ROOM`, `MP_BOTS_MAX`, `MP_BOT_NET` | off, `3`, `12`, off | AI teammates for the host of a private co-op room ([multiplayer-bots.md](multiplayer-bots.md)). Leave **off** for the public beta: they exist so one person can playtest alone. `MP_BOT_NET` is development only. |
| `MP_STATIC` | off | A directory of the built game to serve from the same port (LAN and local testing; staging serves the game from Pages). |

The build-time setting is `VITE_MP_URL`, on the *game's* build.

## First deployment (Docker, one VM)

Not run; every step is the documented procedure for the files in `deploy/multiplayer/`. From `phaser-asteroids/`:

```bash
# 1. On the VM: Docker with the compose plugin, ports 80 and 443 open, a DNS A/AAAA record for the staging name.
git clone … && cd asteroids-bootdev/phaser-asteroids && git checkout feature/online-multiplayer   # or the commit to test
cp deploy/multiplayer/mp.env.example deploy/multiplayer/mp.env      # set MP_ALLOWED_ORIGINS, MP_VERSION=$(git rev-parse --short HEAD)

# 2. Start it. Caddy gets the certificate the first time a request arrives.
MP_VERSION=$(git rev-parse --short HEAD) MP_DOMAIN=mp-staging.example.com \
  docker compose -f deploy/multiplayer/docker-compose.yml up -d --build

# 3. Check.
curl -s https://mp-staging.example.com/health                         # "ok":true, "modes":["coop"], "maxPlayers":4, your MP_VERSION
docker compose -f deploy/multiplayer/docker-compose.yml logs --tail 20 mp   # the "config …" line, then "stats …" lines

# 4. Build the game for staging and open it from a throwaway place (a preview, or localhost with `npm run preview`):
VITE_MP_URL=wss://mp-staging.example.com/mp npm run build
```

Update: pull, rerun step 2 (it rebuilds and restarts the server; **games in progress end**, so do it between sessions).
Rollback: check out the previous commit and rerun it. Stop: `docker compose … down`. There is nothing to back up.

### Without Docker

`npm run mp:build` produces `dist-mp/server.js`, one file with the WebSocket library bundled in. It runs with Node alone:
`MP_PORT=8790 MP_ALLOWED_ORIGINS=… node dist-mp/server.js`. [`hull-havoc-mp.service`](../deploy/multiplayer/hull-havoc-mp.service)
runs it under systemd with a locked-down sandbox and restart-on-failure; put Caddy (or nginx) in front of it the same way.

### nginx instead of Caddy

```nginx
location /mp {
    proxy_pass http://127.0.0.1:8790;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;   # appends; the server reads the right-most entry (MP_TRUST_PROXY=1)
    proxy_read_timeout 75s;      # the client pings every 2 s; the default (60 s) is fine too, never raise it to hours
    proxy_buffering off;
}
location = /health { proxy_pass http://127.0.0.1:8790; }
```

## Secure WebSocket

- `wss://` is required by any HTTPS page, and the Android app's page (`https://localhost`) is HTTPS too. Browsers also refuse
  `ws://` to anything but localhost from a secure page.
- **Origin allowlist.** Browsers send the page's origin on every WebSocket handshake and the server refuses others (`403`). This
  stops other *web pages* from using the server on their visitors' behalf, not a determined script (which can send any header):
  the per-IP, per-session and room caps are what limit those.
- **Proxy.** Caddy and nginx upgrade the connection themselves. Keep read timeouts above the client's 2 s ping and below an hour,
  and never enable response buffering for `/mp`.
- **Certificates** renew themselves under Caddy (the `caddy-data` volume holds them; do not delete it casually: Let's Encrypt rate
  limits repeated issuance).
- **The `?mp=` override.** A build made with `VITE_MP_URL` ignores `?mp=` in the page's URL, so a link cannot point players at
  another server. A build without it (development, LAN, the browser tests) still honours it.

## Logging

One line per event on stdout (Docker's `json-file` driver, rotated by the compose file: 5 × 10 MB; or the systemd journal):

```text
[mp 2026-12-19T21:37:34.410Z] config version=a1b2c3d port=8790 host=0.0.0.0 origins=https://djblackett.github.io maxPlayers=4 versus=false trustProxy=1 …
[mp …] Ada opened QKRT (coop, public)
[mp …] room QKRT: Ada joined (1/4)         …  Bix joined (2/4)
[mp …] room QKRT: round 1 started: coop, 4 ships, 4 seated
[mp …] room QKRT: Cyd dropped              …  Cyd resumed          (or: Cyd lost their seat (away too long) (3 remain))
[mp …] room QKRT: Bix is now the host
[mp …] room QKRT: round 1 over: all_eliminated, team score 5120, 143 s
[mp …] room QKRT: nobody played that round: waiting in the lobby
[mp …] stats rooms=3 playing=2 players=9 sessions=9 faults=0 tick_p50=0.4ms tick_p99=3.1ms tick_max=9.8ms late=2 dropped=0 loop_p99=1.2ms rss=96MB
```

Lines that carry a player's address (and so are personal data): connections closed for flooding or protocol violations, and a
resumed seat (`<address> resumed <name> in <room>`). Names appear in room lines. No tokens, no input and no chat are ever logged.
Keep logs about two weeks; **the privacy policy page does not mention online play yet** and should before players outside the
test group use it ([outstanding](multiplayer-release.md#outstanding)).

What to watch: `faults` stays 0 (anything else is a bug: the line above it has the stack); `tick_p99` well under 16.7 ms;
`dropped` 0 (a dropped tick means the server could not keep time); `late` small. `FATAL …` precedes a restart.

## Health checks

`GET /health` (no authentication, `Access-Control-Allow-Origin: *`; it holds counts, no names or codes):

```json
{"ok":true,"version":"a1b2c3d","uptimeS":3600,"tick":216000,"modes":["coop"],"maxPlayers":4,
 "rooms":3,"sessions":9,"players":9,"playing":2,"roomFaults":0,
 "tickMs":{"p50":0.4,"p99":3.1,"max":9.8,"budget":16.67},"lateRuns":2,"droppedTicks":0,
 "loopLagMs":{"p99":1.2,"max":6.4},"rssMb":96,"heapMb":24,"cpuS":812.4}
```

The Dockerfile's `HEALTHCHECK` and Caddy use it. An external uptime check (a free monitor hitting `https://…/health` every minute,
alerting if `ok` is not true) is the one piece of monitoring worth setting up. `tickMs` and `loopLagMs` cover the last 10 s.

## Failure behaviour

| Event | What happens |
| --- | --- |
| A bug throws inside one room's tick | That room is closed, its players told (`server_error`) and returned to the menu; `roomFaults` counts it; other rooms never notice. |
| A bug throws handling one connection's message | That connection is closed (1011); nothing else is touched. |
| Anything else uncaught | `FATAL` is logged and the process exits for the supervisor (Docker `restart`, systemd) to start again: rooms are lost, clients reconnect and find their seats gone. |
| `SIGTERM` (deploy, `docker stop`) | Players are told (close 1001), then the process exits (after at most 5 s). Clients retry for 30 s. |
| The machine reboots | As above; Docker and systemd start the server again by themselves. |

## Hosting options

Prices change; check them before choosing. In order of fit:

1. **A small VPS** (Hetzner Cloud, DigitalOcean, Linode, Vultr, AWS Lightsail: all offer a 1–2 vCPU, 1–2 GB machine in the low
   single-digit to roughly ten dollars a month, with terabytes of traffic included). The simplest, cheapest and most predictable
   home for one long-lived process, and the files here are made for it. Take the cheapest 2 vCPU / 2 GB class, in the region
   nearest the players. **Recommended for the beta.**
2. **Fly.io** (one `shared-cpu` machine, always on, never scaled to zero or beyond one; its proxy terminates TLS and sets
   `X-Forwarded-For`, so `MP_TRUST_PROXY=1` and no Caddy). Works with the same Dockerfile. A fair choice if you would rather not
   run a VM; needs a `fly.toml` (not included: it is a platform file that should be written against its current docs) and a
   health check on `/health`.
3. **Render / Railway** paid always-on services: WebSocket-capable and simple, a little dearer; free tiers that sleep are not
   usable (they would drop every game).
4. **Cloudflare Durable Objects**: the natural long-term home next to the existing Pages site and Worker (one object per room),
   and the one that scales, but it is a port of the tick pump and session routing (days), and its pricing for a 60 Hz loop needs
   checking. Not for the beta.
5. **Not suitable**: Cloudflare Pages/Workers alone, Vercel and Netlify functions (no long-lived sockets); Cloud Run (WebSockets work
   but connections are cut at the request limit and instances scale to zero or out, which breaks in-memory rooms).

Free "always free" VM tiers can work for a trial but have capacity and reclaim risks that are not worth it for a playtest with
four people who have set aside the time.
