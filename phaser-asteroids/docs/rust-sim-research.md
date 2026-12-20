# Portable Rust simulation: comparative performance research

Branch `research/rust-sim-core` (from `feature/online-multiplayer` at 296b07e), 2026-12-20. Everything lives in
[`research/rust-sim/`](../research/rust-sim); nothing outside it changed. The production game, the frozen ranked engines, the
multiplayer protocol and the release candidate are untouched. Nothing was deployed or provisioned. Raw data is in
[`research/rust-sim/results/`](../research/rust-sim/results).

## Summary

- **Parity reached for everything the product ships.** The Rust core reproduces the TypeScript `GameSim` and `verifyReplay` bit for
  bit: ranked, local two-player and online co-op, particles and stars included. Evidence: 42 lockstep runs (216,709 ticks), byte-identical online
  snapshots, all 5 frozen 1.2.0 fixtures, and 110 adversarial replays. The equivalence contract is fixed-step play under V8's own
  math (fdlibm `sin`/`cos`). Two things are outside it: arbitrary frame times (`Math.pow` with any exponent) and the hidden versus mode's
  lag compensation, which was not ported.
- **Rust is 2.4–2.7× faster than TypeScript on the same algorithm, not 10×.** Warm verification of the longest replay found
  (45,865 ticks) takes 109–116 ms in Node TS, 46–49 ms as WASM in Node and 41–47 ms native. Over 40% of native time is JSON parsing:
  V8's `JSON.parse` takes 9.5 ms for the 4 MB replay, the Rust parser 18–20 ms.
- **TypeScript has an easy algorithmic win of its own.** A verifier does not need to move particles and stars. Skipping that
  motion makes TS verification 19% faster (108.9 → 88.1 ms) with identical verdicts and an identical per-tick gameplay state. Tests
  prove both.
- **Cloudflare: Rust/WASM does not change feasibility, and barely changes cost.** The Free plan's 10 ms per request fails
  for a typical game in either implementation. Measured in local workerd, a typical game costs 33 ms as WASM and 57 ms as frozen TS. On the Paid plan
  the configured `cpu_ms = 5000` leaves 13× headroom over the worst case, and CPU billing is $0.02 per million CPU-ms. A million
  typical verifications a month would cost about $0.54 in CPU over the included 30M CPU-ms with TS, and about $0.06 with WASM.
- **Multiplayer CPU is dominated by compression, not simulation.** Measured per room-tick, the simulation alone costs 12.6 µs in TS
  and 1.6 µs native. With snapshots it costs 18.4 µs in TS and 8.3 µs native. With permessage-deflate it costs 100–160 µs (TS) and
  39–97 µs (native). The bench work is about a quarter of what the real server spends per room (staging measured about 2.2% of a core
  per room); the rest is sockets, framing and the event loop.
- **One real advantage of WASM on the client: identical math everywhere.** Chrome, Edge, Firefox and Android Chrome compute different
  last bits of `sin`/`cos`/`atan2`/`exp` than Node. Their TS game therefore departs from the server's bit-level state within 12–866 ticks. In
  every experiment the verdict was unchanged anyway: 0 of 40,000 simulated cross-engine replays, and 12 of 12 real-browser runs. WASM
  would make client and server compute the same bits by construction.
- **Recommendation: keep TypeScript in production and do not migrate now.** Apply the TS algorithmic wins first, and work on snapshot
  encoding and compression for multiplayer. Keep the Rust core as a differential oracle and an option. The roadmap is at the end.

## Contents

1. [What was built](#what-was-built)
2. [Phase 1: TypeScript baseline](#phase-1-typescript-baseline)
3. [Phase 2: equivalence contract and differential verification](#phase-2-equivalence-contract-and-differential-verification)
4. [Phase 3: the Rust crate](#phase-3-the-rust-crate)
5. [Phase 4: implementation comparison](#phase-4-implementation-comparison)
6. [Phase 5: Cloudflare Worker verification](#phase-5-cloudflare-worker-verification)
7. [Phase 6: multiplayer scalability](#phase-6-multiplayer-scalability)
8. [Phase 7: browser WASM and Android](#phase-7-browser-wasm-and-android)
9. [Hardware estimates](#hardware-estimates)
10. [Risks and maintenance](#risks-and-maintenance)
11. [Incomplete work and open issues](#incomplete-work-and-open-issues)
12. [Recommendation and roadmap](#recommendation-and-roadmap)
13. [Reproducing](#reproducing)

## What was built

```
research/rust-sim/
  crates/hh-sim       the simulation, no I/O: GameSim port, verifyReplay, JS-exact math and JSON, snapshot encoder, bot, bench room
     |-- jsmath.rs        Math.* bit-exact with V8: fdlibm sin/cos (port of V8's ieee754.cc), libm atan2/exp, V8 Kahan hypot
     |-- json.rs          JSON.parse semantics (duplicate keys, any depth) and JS Number::toString
     |-- game.rs          the GameSim port (2,253 lines; each piece names the TS function it mirrors)
     |-- replay.rs        validate + verify, the same result JSON as src/replay/verifier.ts
     |-- snapshot.rs      the online snapshot frame, byte-identical to Room.broadcastSnapshot's JSON
     `-- digest.rs        a walk of every observable field (FNV/rotl) mirrored in harness/digest.ts
  crates/hh-wasm      C ABI exports for wasm32 (no wasm-bindgen) and for an Android .so: sim, verify, render, snapshot, room
  crates/hh-native    CLI: verify, rooms (threads + miniz deflate), scan (seed search), flip (cross-engine experiment)
  crates/mathprobe    which Math implementation a runtime matches, from a sample file
  harness/            TS: differential driver, bench driver, workerd bench, browser + Android drivers, profile summariser
  tests/              vitest: differential suite (12 tests), presentation-free verifier (2 tests)
  demo/               canvas adapter over the WASM sim, playable, with a lockstep benchmark mode
  workerd/            a local-only Worker (wrangler dev --local) with frozen TS, live TS and WASM verifier routes
```

```
                   same inputs                                  
 replay / bot  ──────────────┬──────────────────────────┐       
                             v                          v       
                 TypeScript GameSim               hh-sim (Rust)  
                 (src/core, untouched)            native | WASM in Node | WASM in browser
                             │                          │
                 harness/digest.ts walk           digest.rs walk
                             └──────── compare every tick ┘ ──> first divergent field, both values as bits
```

Dependencies: `libm` (atan2, exp) for the simulation; `flate2`/miniz only in the native CLI. Release builds use LTO, one codegen
unit, and `panic = abort`.

## Phase 1: TypeScript baseline

Host for every number unless stated otherwise: Windows 11, Intel i7-12700K (20 logical cores), Node v26.13.0 (V8 14.6.202.34).
Warm figures are 15 repetitions in one process. "Cold" is the first call in a fresh process, 3–5 processes, p50.

**Replay verification** ([verify-matrix.md](../research/rust-sim/results/verify-matrix.md)). The corpus is the 5 frozen fixtures plus bot
games picked by a 100,000-game seed scan: the longest (seed 27248, 45,865 ticks), the longest under stress and under input jitter
(the largest replay, 3.9 MB), a typical game (11,451 ticks, close to the scan's mean of about 13,500) and a near-idle one.

| replay | ticks | frozen 1.2.0 warm p50 | live TS warm p50 | live TS cold | µs/tick | CPU ms per verify | peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|
| fixtures (3 full games) | 19,381–19,528 | 50.3–50.5 ms | 51.2–52.5 ms | 105–120 ms | 2.6–2.7 | 70–75 | 163–172 MiB |
| bot-typical | 11,451 | 30.8 | 30.2 | 82.9 | 2.6 | 43.8 | 140 |
| bot-longest | 45,865 | 112.7 | 115.8 | 194.4 | 2.5 | 146.9 | 198 |
| bot-max-inputs (3.9 MB) | 39,315 | 104.1 | 99.6 | 178.6 | 2.5 | 122.9 | 196 |

- The CPU time exceeds the wall time because V8 compiles and collects garbage on helper threads.
- Warm runs vary noticeably: the standard deviation is 8–17 ms on 100 ms verifications. WASM's is 1–3 ms.
- **The 20-minute worst case was not observed.** No bot game in 100,000 seeds (normal, stress, input jitter) reached the 72,000-tick ranked limit.
  Extrapolating linearly at 2.5 µs/tick gives about 180 ms for TS in Node. The replay itself would be about 6.5 MB, inside the 8 MiB limit.

**Where the time goes** ([profile-ts-verify.md](../research/rust-sim/results/profile-ts-verify.md), V8 CPU profile, longest replay):

| | share of samples |
|---|---:|
| `processCollisions`, inclusive (brute-force circle tests: `circlesOverlap` alone 11.8%) | 29% |
| `ParticleSystem.update` (pure presentation) | 15% |
| `JSON.parse` (native, attributed to its caller) | ~5% |
| garbage collector | 4.4% |
| everything else in `GameSim.step` (entities, timers, players, UFOs, power-ups) | the rest |

The cost is spread across the simulation. Garbage collection is small. Particle motion is the one cost a verifier can drop without touching
the rules (Phase 4).

**Rooms** ([rooms-matrix.md](../research/rust-sim/results/rooms-matrix.md)). The bench room is the server's `Room` loop without
sockets: four bot ships, a co-op round restarting on game over, a snapshot frame per member every second tick, and each frame
compressed by `ws`'s own `PerMessageDeflate` with the server's settings (`multiplayer/deflate.ts`). One thread, flat out:

| work per room-tick (TS) | 1 room | 8 rooms | 32 rooms |
|---|---:|---:|---:|
| simulation only | 47.8 µs | 19.0 | 12.6 |
| + snapshot JSON | 73.9 | 33.1 | 18.4 |
| + permessage-deflate | 160.3 | 100.4 | 113.0 |

The single-room rows are mostly JIT warm-up and timer overhead. CPU here counts zlib's helper threads; the JS profile
([profile-ts-rooms.md](../research/rust-sim/results/profile-ts-rooms.md)) cannot see that work, and it is most of the CPU.

## Phase 2: equivalence contract and differential verification

**The contract.** Rust and TypeScript must produce bit-identical state, for the same inputs, under these conditions:

- Fixed-step play (`FIXED_DT`, plus frame times whose `dt * 60` is 0, 1 or 2, the only `Math.pow` exponents for which correctly
  rounded and V8 results always agree).
- The math V8 uses in Node and in Cloudflare's workerd. Its `sin`/`cos` are fdlibm, because those builds do not set
  `V8_USE_LIBM_TRIG_FUNCTIONS`. Its `atan2`/`exp` match the `libm` crate and its `hypot` is V8's Kahan algorithm.
- `JSON.parse` semantics for replays: the last duplicate key wins, any nesting depth (V8 parses 5,000 levels), and JS number printing.

Probe of 200,000 samples per function, against Node ([mathprobe.md](../research/rust-sim/results/mathprobe.md)): 0 mismatches for
`sin`, `cos`, `atan2`, `exp` and `hypot`. General `pow` mismatches in about 10% of samples. That is why it is excluded, and why fixed
steps matter.

**Results** ([differential-full.md](../research/rust-sim/results/differential-full.md)):

| check | result |
|---|---|
| Frozen 1.2.0 fixtures through the Rust verifier | 5/5 equal to the recorded result and to live TS |
| Lockstep, full state digest after every tick (12 bot, 12 local 2P incl. shared lives and friendly fire, 12 online co-op with joins, leaves, null and catch-up commands, 6 pow-exact variable frames) | 42 runs, 216,709 ticks, no divergence |
| Online snapshot frames (co-op runs) | byte-identical JSON |
| Adversarial and malformed replays (110: wrong root types, header and config tampering, malformed or out-of-order inputs, type confusion, extreme and denormal values, forged claims, option variants, and raw-JSON cases such as duplicate keys, `NaN`, truncation and 5,000-deep nesting) | 110/110 identical verdicts |
| Negative control: one ulp added to one asteroid coordinate | caught at `asteroids[0].position` on that tick |
| Arbitrary frame times (outside the contract) | diverges in 13–82 ticks, always first in a particle velocity, by 1 ulp |

**How a divergence is reported.** The digest walk visits every observable field in a fixed order, the same in TS and Rust. On the
first tick whose digests differ, both sides dump the walk, and the first differing field is printed with both values in decimal and as
IEEE bits. For example: `particles[32].vx: ts -15.60044912078875 (c02f336e11316637) / rust -15.600449120788753 (c02f336e11316638)`.

**What differs and is allowed to.** Parse-error messages are worded differently from V8's `SyntaxError` text; both reject, at the same
position in most cases. The verdict carries the reason code, which is identical.

**Cross-engine robustness: does a last-bit difference change a ranked verdict?** Today the browser's TS sim and the server's TS
verifier already run on different math: Chrome's `sin`/`cos` are glibc-derived, Firefox has its own, and Node uses fdlibm. Two experiments:

- *Simulated* ([flip-rate.json](../research/rust-sim/results/flip-rate.json), `hh-native flip`): 20,000 bot games are recorded under
  Node's math. Each is replayed, with the same inputs, (a) under a port of glibc `sin`/`cos` and (b) with a random 1-ulp error in 3.5%
  of `sin`/`cos`/`atan2` results (Chrome's measured disagreement rate).
  **0 of 20,000 verdicts changed in either variant**, although the bit-level state departed in every traced game (first divergent tick
  12–2,272, median 292–652), and 74–86% still differed at game over. The divergences are single-ulp velocities on short-lived shots,
  UFO shots and fragments ([flip-explain.jsonl](../research/rust-sim/results/flip-explain.jsonl)). A collision outcome only flips if a
  distance lands within about 1e-13 of a radius.
- *Real browsers* (demo bench): TS in the browser's own Math, and WASM, on the same inputs. In Chrome 159, Edge 159, Firefox 162
  and Android Chrome 156 the state departed at ticks 274–866, and **game-over tick and score agreed in all 12 runs**. The frozen
  fixtures also reproduce in Chrome, Edge and Firefox
  ([browser-fixtures-*.md](../research/rust-sim/results/browser-fixtures-chrome.md)).

The risk exists but is very small, and it exists today with or without Rust. A WASM client sim would remove it.

## Phase 3: the Rust crate

| | |
|---|---|
| Size | hh-sim 5,216 lines of Rust; the TS core it mirrors (`src/core`) is 3,120 lines; the difference is the math and JSON layers |
| Dependencies | `libm` (simulation); `flate2` (native CLI only) |
| Targets built | Windows x64 native; wasm32-unknown-unknown (301 KB, 104 KB gzip); Android aarch64 and x86_64 with NDK 28 (CLI about 762 KiB, C-ABI `.so` 613/634 KiB) |
| Not built | Linux native: no Linux Rust toolchain on this machine (the CLI has `/proc` support for it) |
| Kept outside the core | rendering, audio, input, networking, compression |
| Not ported | versus lag compensation (`GameSimOptions.lagCompensation`), used only by the hidden versus mode |

The only optimisations made were ones a profile called for:

- **Replay parser.** Replays are parsed into a flat document with borrowed strings: 51 → 21 ms and 5.5M → 2,243 allocations on 4 MB.
- **Snapshot number formatting.** Numbers are printed without allocating: native snapshot p50 dropped from 45 to 14 µs.

An optimisation that measured no gain (a Clinger fast path for numbers) was reverted.

## Phase 4: implementation comparison

Warm p50 ms on the corpus ([verify-matrix.md](../research/rust-sim/results/verify-matrix.md),
[verify-matrix-opt.md](../research/rust-sim/results/verify-matrix-opt.md)). Every implementation returned the identical verdict on
every replay; the bench aborts otherwise.

| replay (ticks) | frozen TS | live TS | **TS, no presentation** | WASM in Node | WASM, no presentation | native | native, no presentation |
|---|---:|---:|---:|---:|---:|---:|---:|
| fixture game-over-reference (19,381) | 50.5 | 50.9–51.2 | 41.6 | 19.8–21.0 | 15.2 | 20.2 | – |
| bot-typical (11,451) | 30.8 | 30.1–30.2 | 24.5 | 12.1–12.8 | 8.3 | 11.3 | – |
| bot-longest (45,865) | 112.7 | 108.9–115.8 | 88.1 | 45.9–49.0 | 32.3 | 41.4–47.3 | 32.7 |
| cold, bot-longest | 190.5 | 188.7–194.4 | 161.0 | 72.6–76.7 | 56.5 | 46.4 | – |
| peak RSS, bot-longest | 199 MiB | 198 | 198 | 155 | 156 | 29 | – |

Where two values are given they come from the two matrix runs.

**Language versus algorithm.**

| change | factor |
|---|---:|
| TS → WASM, same algorithm (full simulation) | 2.4× |
| TS → WASM, same algorithm (no presentation) | 2.7× |
| TS → TS without presentation (algorithmic) | 1.24× (−19%) |
| WASM → native | about 1.0–1.1× on long replays; native wins clearly only on short ones (no JIT or WASM compile to pay) |
| Rust's own JSON parser vs V8's `JSON.parse` (4 MB) | 18–20 ms vs 9.5 ms: V8 is 2× faster here |

Per tick the WASM sim costs about 0.7–1.1 µs and TS about 2.4–2.7 µs. Native's advantage is startup (cold equals warm), memory (7×
less) and variance, not steady-state throughput against WASM.

**Startup and boundary.**

- WASM module compile and instantiate: about 1.1 ms in Node, 1–3 ms in desktop browsers, 81 ms in the Android emulator.
- One `sim_step` call with an input copy: 66–150 ns in desktop browsers, 353 ns in the emulator.
- The render export plus reading its 164 floats: 0.5–1.1 µs per frame on desktop.

The boundary is negligible at 60 Hz.

## Phase 5: Cloudflare Worker verification

**Limits** (developers.cloudflare.com, Workers limits page updated 2026-12-17, pricing page 2026-12-08):

| | Free | Paid ($5/month minimum) |
|---|---|---|
| CPU per HTTP request | 10 ms | default 30 s, up to 5 min via `limits.cpu_ms`; I/O waits do not count |
| Memory per isolate | 128 MB (WASM included) | 128 MB |
| Requests | 100,000/day | 10M/month included, then $0.30/M |
| CPU billing | – | 30M CPU-ms/month included, then $0.02 per million CPU-ms |
| Script size | 64 MiB uncompressed (WASM included) | same |
| WASM | precompiled module import; SIMD yes, threads no | same |

The production `server/wrangler.toml` sets `cpu_ms = 5000`.

**Measured: local workerd** (`wrangler dev --local`, the same runtime, not Cloudflare's machines)
([workerd-matrix.md](../research/rust-sim/results/workerd-matrix.md)). The table shows p50 minus the time to receive the body. Body
receipt over loopback is noisy (17–90 ms), so read these values with ±10 ms:

| replay | frozen TS (as deployed) | WASM | read + parse only |
|---|---:|---:|---:|
| fixture-stopped-early (900 ticks) | 3.4 ms | 1.3 ms | about 0 |
| bot-typical (11,451) | 56.7 | 32.8 | 6.3 |
| fixtures (19.4k) | 58–94 | 46–57 | 5–9 |
| bot-longest (45,865) | 237 | 124 | 28 |

Local workerd ran both implementations about 2× slower than Node on the same machine. This is local workerd only; Cloudflare's
production CPU time was *not* measured, because that needs a deploy. Do not read Worker CPU off the native numbers.

**Feasibility.**

- **Free plan: infeasible with either implementation.** A typical game needs 33 ms (WASM) to 57 ms (TS) against the 10 ms limit.
  Only games shorter than about 2,000 (TS) to 3,500 (WASM) ticks, under a minute of play, fit. The "built-in flexibility" for occasional overruns is not something to build on.
- **Paid plan: comfortable with either.** The extrapolated 72,000-tick worst case is about 375 ms TS or 195 ms WASM, which is 13–26×
  under the configured 5,000 ms. Memory is well under 128 MB.
- **Cost: negligible.** At 57 ms per typical TS verification, the included 30M CPU-ms cover about 525,000 submissions a month. A
  million a month costs about $0.54 in CPU beyond that, and about $0.06 with WASM; the requests themselves fall inside the 10M
  included. Moving to Rust saves cents.

**Alternatives, if verification ever has to leave the Paid Worker:**

- **Algorithmic.** Skip presentation in the verifier: −19% in TS, −30% in WASM. This needs a new frozen engine version or a verifier
  option; the existing frozen engines must stay as they are.
- **Incremental verification.** Split a run into server-controlled slices, persisting the sim state between requests (a Durable
  Object or a queue consumer). This needs exact state serialisation, which the Rust core's digest walk is halfway to. It was not
  built, and it is only worth building for a Free-plan goal.
- **Offload to the multiplayer VPS or a verification worker.** Native costs 11 ms for a typical game, 47 ms for the longest and
  29 MiB peak. One core verifies about 90 typical games a second.

## Phase 6: multiplayer scalability

[rooms-matrix.md](../research/rust-sim/results/rooms-matrix.md) shows TS and WASM in Node worker threads, and native Rust threads,
running flat out. The three implementations' room digests were checked equal for every configuration. CPU µs per room-tick:

| work | rooms / threads | TS | WASM in Node | native |
|---|---|---:|---:|---:|
| sim only | 32 / 1 | 12.6 | 2.0 | 1.6 |
| sim only | 128 / 16 | 59.3 | 5.7 | 2.3 |
| sim + snapshot JSON | 32 / 1 | 18.4 | 13.2 | 8.3 |
| sim + snapshot JSON | 128 / 16 | 77.0 | 24.4 | 12.9 |
| sim + snapshot + deflate | 8 / 1 | 100.4 | 70.6 | 42.9 |
| sim + snapshot + deflate | 32 / 4 | 157.1 | 81.6 | 68.4 |
| sim + snapshot + deflate | 128 / 16 | 222.8 | 166.4 | 185.8 |

- **Compression dominates.** Deflate is two-thirds to nine-tenths of the CPU in every implementation, and the language barely moves it: zlib in Node and
  miniz in Rust are both C-speed.
  - Miniz's fixed 32 KiB window compresses better (wire/raw 0.153–0.163) than the server's windowBits 13 (0.185–0.196), at a cost.
  - The cheapest lever is the snapshot format, not the language: binary or delta frames shrink both the bytes and the deflate work.
- **The simulation is where Rust shows.** Per room-tick, WASM and native use 6–8× less CPU than TS, and run 4× faster in wall-clock
  throughput. CPU and wall differ because V8's GC and JIT threads add CPU in TS. This includes four bot decisions per tick, so it is
  not the same ratio as verification. With snapshots, WASM's advantage halves: it builds JSON in linear memory and crosses into JS as a
  string.
- **Parallel rooms.** Throughput scales to 16 threads: sim-only native reaches 3.76M room-ticks/s and TS 250k. At 128 rooms the TS per-tick
  cost rises because of GC, a 919 MiB RSS and core oversubscription. Native peak RSS is 186 MiB against 919 MiB for TS.
- **Saturation, not real time.** At 128 rooms/16 threads the bench is deliberately oversubscribed (20 logical cores), and Node's
  deflate queues on libuv's 4-thread pool. Raising `UV_THREADPOOL_SIZE` to 16 lifts WASM from 20k to 31k room-ticks/s
  ([rooms-threadpool.md](../research/rust-sim/results/rooms-threadpool.md)). Every configuration still has 2–4× the 7,680
  room-ticks/s that 128 rooms need at 60 Hz. The "late thread tick" counts in the matrix measure the queue, not a paced server.
- **Process distribution and real sockets were not measured for Rust.** Process distribution was not measured for TS either (worker threads only).

## Phase 7: browser WASM and Android

**Demo** ([`demo/`](../research/rust-sim/demo)): a canvas adapter (237 lines with the bench) over `sim_render` (a flat f32 layout), playable with the
keyboard. It is a dev demo, not Phaser and not the product. Its bench mode runs TS and WASM in lockstep in the page
([demo-*.json](../research/rust-sim/results/demo-chrome.json)). Timings are whole runs divided by ticks, since browsers coarsen
`performance.now()`.

| | Chrome 159 | Edge 159 | Firefox 162 | Android Chrome 156 (x86_64 emulator) |
|---|---:|---:|---:|---:|
| TS sim µs/tick | 2.1–2.3 | 2.1–2.3 | 3.5–3.9 | 10–20 |
| WASM sim µs/tick | 0.75–0.81 | 0.77–0.81 | 0.83–0.87 | 3.6–7.2 |
| state departs (TS browser math vs WASM) at tick | 274–799 | 274–799 | 274–866 | 274–799 |
| same game-over tick and score | 3/3 | 3/3 | 3/3 | 3/3 |
| WASM fetch + compile | 16 ms | 13 ms | 45 ms | 287 ms |

Notes on the table:

- The emulator is software-virtualised and about 5× slower than the host, so its figures show only that the path works.
- The test games differ by engine: Chrome and Firefox make different games, because the bot reacts to a state computed with different math.
- Canvas drawing dominated in headless Firefox (about 210 µs/frame, software canvas).

**Android.**

- The core cross-compiles with NDK 28 for aarch64 and x86_64 (`android-build.mjs`).
- On an Android 15 x86_64 emulator, all 10 corpus verdicts are identical to the host's (`android-verify.mjs`,
  [android-verify.md](../research/rust-sim/results/android-verify.md)). That covers bionic, NDK clang/LLD and a different OS.
- No ARM64 device was connected, so ARM64 runtime results are missing. The ARM64 binary is built but not run.
- **Integration.** The app is a Capacitor WebView, so the browser WASM path *is* the Android path: no JNI is needed. The C-ABI
  `.so` would matter only for a native (non-WebView) client.

## Hardware estimates

Measured, and extrapolated (marked *ext.*) from those measurements. No production hardware was measured.

| question | answer | basis |
|---|---|---|
| CPU per ranked verification, typical game | Node TS 30 ms; native 11 ms; local workerd TS 57 ms, WASM 33 ms | measured |
| CPU per ranked verification, 20-minute worst case | Node TS ≈180 ms, native ≈75 ms, workerd TS ≈375 ms, WASM ≈195 ms | *ext.* linear in ticks from the 45,865-tick replay |
| Verifications per core per second (typical game) | TS ≈33, native ≈90 | *ext.* from warm p50 |
| Server CPU per co-op room, real server with sockets | ≈2.2% of a core (TS) | measured on the staging setup ([multiplayer-staging.md](multiplayer-staging.md)) |
| Of which sim + snapshot + deflate | ≈0.6% TS, ≈0.26% native | measured in the bench (8 rooms/thread × 60 Hz) |
| Gain from moving the room tick to Rust, networking left in Node | ≈2.2% → ≈1.9% per room (about 15%) | *ext.*: only the bench's share shrinks |
| Rooms per 2-vCPU VPS, TS as it is | ≈15–20 per process (event loop headroom); ≈60 if spread over worker threads or processes at 70% load | measured (single process) / *ext.* (spread) |
| Memory per room | ≈1 MB per player plus 70 MB for the process (TS); native bench ≈1.4 MB per room | measured |

## Risks and maintenance

- **Two implementations of the rules.** Every gameplay change has to be ported and re-verified, and divergences hide in single ulps.
  The digest walk and lockstep harness make that mechanical, but it is a standing cost.
  - The Rust is 1.7× the TS's size, because of the math and JSON layers it must own.
  - Frozen engines stay TypeScript forever, so a Rust verifier would be *in addition to* the TS ones.
- **The math layer is load-bearing.** Bit-exactness relies on hand-ported fdlibm, `libm`'s current results and V8's hypot. A `libm`
  update or a V8 change to its math (as Chrome already made) breaks equivalence silently unless the probes run in CI.
- **pow and variable frame times.** Fine today because the game steps at a fixed dt, but a future feature using `Math.pow` with a
  general exponent, or variable-dt simulation, would fall outside the contract.
- **Not ported: versus lag compensation.** It would have to be ported before versus could use the core.
- **Toolchain.** Rust plus the NDK in CI, and a wasm build in the web pipeline. The WASM uses a raw C ABI (no wasm-bindgen), so the
  JS shim is hand-maintained.
- **What lowers the risk:**
  - The harness is already there.
  - Failures are loud: the first divergent field, with bits.
  - The frozen fixtures are an independent oracle.
  - The cross-engine experiments show verdicts are robust to last-bit noise.

## Incomplete work and open issues

- Linux native build and Linux numbers: not done (no toolchain here).
- ARM64 runtime (device): built, not run; no device was connected.
- Cloudflare production CPU time: not measured (no deploy); local workerd only.
- A 72,000-tick (20-minute) replay: never produced by the bots; numbers for it are extrapolated.
- Versus mode lag compensation: not ported.
- Phaser integration: the demo uses a minimal canvas adapter, not Phaser.
- Node multi-process room distribution, and Rust rooms with real sockets (the `ws` protocol): not measured.
- `gcWatch` in the verify bench recorded no GC events. The GC figure (4.4%) comes from the CPU profile instead.
- The first Firefox fixture run timed out earlier in the session; it was not reproduced. The rerun passed.
- The full `npx vitest run` showed 2–3 load-dependent failures that varied between runs:
  - `multiplayer/tests/outbound-host.test.ts`
  - `tests/integration.test.ts`
  - `lab/tests/sim.test.ts`

  All pass alone; this branch changes no code outside `research/`.

## Recommendation and roadmap

**Optimising the TypeScript is the better choice now.** Rust/WASM is a real 2.4–2.7× on the simulation, and native Rust is lean in
memory. But the product's costs are not dominated by the simulation:

- Ranked verification is already cheap on the Paid plan, and impossible on Free for either implementation.
- Multiplayer CPU is mostly compression and networking.

A second implementation of the rules would cost more in maintenance than it saves.

Incremental roadmap:

1. **Now, TS only.**
   - Ship a presentation-free verification path in the *next* frozen engine version: −19%, proved safe by `tests/ts-opt.test.ts`.
   - For multiplayer, measure binary or delta snapshots and compression settings: the largest lever per room.
   - Spread rooms over worker threads or processes when one event loop is no longer enough.
2. **Keep the Rust core as a test oracle** on this branch: a nightly or on-demand differential run against the live TS, which catches
   accidental non-determinism in TS changes, plus the math probes for new Node, workerd and Chrome releases.
3. **Only if a trigger appears:**
   - (a) A cross-engine ranked mismatch is reported, or Safari/iOS support is planned: run the client sim as WASM so client and server
     compute identical bits.
   - (b) Verification has to move off Workers: native verification on the VPS.
   - (c) Hundreds of concurrent rooms: a native room server, after snapshot encoding has been fixed.

   Each would start as a shadow run next to the TS path, never as a replacement for a frozen engine.

## Reproducing

From `phaser-asteroids/` (Windows, Git Bash). Rust 1.90 with the `wasm32-unknown-unknown` target; for Android, `aarch64-linux-android`
and `x86_64-linux-android` targets and an NDK under `ANDROID_HOME`.

```bash
cd research/rust-sim
cargo build --release -p hh-native
cargo build --release -p hh-wasm --target wasm32-unknown-unknown
cargo test --release -p hh-sim
cd ../..
npx vite build --config research/rust-sim/vite.harness.config.ts        # dist/diff.js, dist/bench.js
npx vitest run --config research/rust-sim/vitest.config.ts              # differential + presentation-free suites (14 tests)
node research/rust-sim/dist/diff.js > research/rust-sim/results/differential-full.md
cd research/rust-sim
node dist/bench.js corpus                                               # results/corpus (gitignored)
node dist/bench.js matrix-verify > results/verify-matrix.md
node dist/bench.js matrix-verify --impls ts,ts-opt,wasm,wasm-nopres --out verify-matrix-opt > results/verify-matrix-opt.md
node dist/bench.js matrix-rooms > results/rooms-matrix.md
node harness/workerd-bench.mjs                                          # local wrangler dev, writes results/workerd-matrix.*
./target/release/hh-native scan --count 40000                           # seed search (the corpus seeds are fixed)
cargo build --release -p hh-native --features trig-variants --target-dir target/variants
./target/variants/release/hh-native flip --count 20000 --trace 500      # cross-engine experiment
cd ../..
npx vite build --config research/rust-sim/demo/vite.config.ts
node research/rust-sim/harness/browser-demo.mjs "<path to chrome.exe | msedge.exe | firefox.exe>" 72000
node research/rust-sim/harness/browser-fixtures.mjs "<browser exe>"
node research/rust-sim/harness/android-build.mjs aarch64                 # and x86_64
node research/rust-sim/harness/android-verify.mjs <adb serial> x86_64
node --cpu-prof --cpu-prof-dir research/rust-sim/results/tmp/prof research/rust-sim/dist/bench.js verify --impl ts --file research/rust-sim/results/corpus/bot-longest.json
node research/rust-sim/harness/profile-summary.mjs <profile> 30
```
