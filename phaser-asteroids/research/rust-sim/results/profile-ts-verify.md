# TypeScript verifier profile: bot-longest (45,865 ticks), 1 cold + 15 warm verifications, Node v26.13.0, 100 µs sampling

Bundled names: `update` at common:545 is `ParticleSystem.update`; `verify dist/bench.js` self time is V8's native `JSON.parse` attributed to its caller.

total sampled 2222 ms

| self % | self ms | function |
|---:|---:|---|
|  15.1 | 335 | `update assets/common-BtxtIvh6.js:545` |
|  11.8 | 261 | `circlesOverlap assets/common-BtxtIvh6.js:221` |
|   8.6 | 191 | `verifyReplay assets/common-BtxtIvh6.js:2583` |
|   7.3 | 163 | `processCollisions assets/common-BtxtIvh6.js:1801` |
|   5.5 | 123 | `substep assets/common-BtxtIvh6.js:1655` |
|   4.9 | 108 | `verify dist/bench.js:359` |
|   4.4 | 97 | `(garbage collector)` |
|   3.8 | 84 | `collideShotsWithAsteroids assets/common-BtxtIvh6.js:1883` |
|   3.4 | 76 | `updateAsteroid assets/common-BtxtIvh6.js:386` |
|   3.3 | 74 | `updateEntities assets/common-BtxtIvh6.js:1772` |
|   2.3 | 50 | `wrap assets/common-BtxtIvh6.js:227` |
|   2.1 | 46 | `updatePlayer assets/common-BtxtIvh6.js:799` |
|   2.1 | 46 | `updateTimers assets/common-BtxtIvh6.js:1671` |
|   1.8 | 41 | `getForwardVector assets/common-BtxtIvh6.js:183` |
|   1.1 | 26 | `nearestOverlappingPlayer assets/common-BtxtIvh6.js:1812` |
|   1.1 | 24 | `(anonymous) assets/common-BtxtIvh6.js:246` |
|   1.1 | 23 | `timeNormalizedDamping assets/common-BtxtIvh6.js:217` |
|   1.0 | 23 | `(anonymous) assets/common-BtxtIvh6.js:1699` |
|   1.0 | 23 | `updateUfo assets/common-BtxtIvh6.js:1366` |
|   0.9 | 20 | `(idle)` |
|   0.9 | 19 | `toPlayerInput assets/common-BtxtIvh6.js:2346` |
|   0.7 | 16 | `updateShot assets/common-BtxtIvh6.js:599` |
|   0.7 | 16 | `scrollStarfield assets/common-BtxtIvh6.js:1762` |
|   0.7 | 15 | `collectPowerUps assets/common-BtxtIvh6.js:1982` |
|   0.7 | 15 | `collidePlayersWithAsteroids assets/common-BtxtIvh6.js:1869` |
|   0.7 | 14 | `run dist/bench.js:339` |
|   0.6 | 14 | `updatePowerUp assets/common-BtxtIvh6.js:1042` |
|   0.6 | 14 | `(anonymous) assets/common-BtxtIvh6.js:1668` |
|   0.6 | 13 | `collidePlayersWithUfos assets/common-BtxtIvh6.js:1945` |
|   0.6 | 13 | `validateReplayStructure assets/common-BtxtIvh6.js:2392` |

| inclusive % | function |
|---:|---|
|  87.6 | `verifyReplay` |
|  77.2 | `step` |
|  29.0 | `processCollisions` |
|  11.8 | `updateEntities` |
|  16.1 | `update` |
