# TypeScript room profile: 8 four-ship rooms, 6,000 ticks, snapshots + permessage-deflate, one worker thread, Node v26.13.0

The worker thread's JS profile. Process CPU was 4,671 ms for 1,869 ms wall: most of the difference is zlib deflate on libuv's thread pool, which a JS profile cannot see (`processChunk` is only the JS side of it). `step dist/bench.js:148` self time is the room step including V8's native `JSON.stringify` of each frame, attributed to its caller.

total sampled 1861 ms

| self % | self ms | function |
|---:|---:|---|
|  23.4 | 436 | `(idle)` |
|  11.4 | 213 | `step dist/bench.js:148` |
|   8.2 | 152 | `processChunk node:zlib:525` |
|   4.2 | 79 | `(anonymous)` |
|   3.8 | 72 | `decide dist/bench.js:30` |
|   3.7 | 69 | `update assets/common-CciBal2m.js:545` |
|   3.3 | 62 | `(program)` |
|   3.1 | 58 | `(garbage collector)` |
|   2.3 | 43 | `circlesOverlap assets/common-CciBal2m.js:221` |
|   1.8 | 33 | `encodeWorld assets/common-CciBal2m.js:2865` |
|   1.7 | 32 | `updatePlayer assets/common-CciBal2m.js:799` |
|   1.5 | 29 | `processCollisions assets/common-CciBal2m.js:1801` |
|   1.5 | 28 | `(anonymous) lib/permessage-deflate.js:439` |
|   1.3 | 25 | `roomJob dist/bench.js:512` |
|   1.2 | 22 | `createUnsafeAlignedBuffer node:internal/buffer:1132` |
|   1.2 | 21 | `collideShotsWithAsteroids assets/common-CciBal2m.js:1883` |
|   1.1 | 20 | `(anonymous) dist/bench.js:510` |
|   1.0 | 18 | `idOf assets/common-CciBal2m.js:2857` |
|   1.0 | 18 | `processCallback node:zlib:545` |
|   0.9 | 17 | `updateEntities assets/common-CciBal2m.js:1772` |
|   0.8 | 15 | `now` |
|   0.8 | 14 | `substep assets/common-CciBal2m.js:1655` |
|   0.7 | 13 | `updateTimers assets/common-CciBal2m.js:1671` |
|   0.7 | 13 | `wrap assets/common-CciBal2m.js:227` |
|   0.7 | 12 | `(anonymous) assets/common-CciBal2m.js:1699` |

| inclusive % | function |
|---:|---|
|  42.5 | `step` |
|  22.1 | `stepAll` |
|   0.0 | `encode` |
|   0.0 | `broadcast` |
|   0.0 | `snapshot` |
|   0.0 | `deflate` |
|   3.8 | `compress` |
|   0.0 | `stringify` |
|   3.8 | `decide` |
