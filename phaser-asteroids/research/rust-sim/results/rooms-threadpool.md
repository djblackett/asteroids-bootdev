# Room bench at saturation: libuv thread-pool size (Node deflate)

128 four-ship rooms on 16 worker threads, 3,600 ticks, snapshots + permessage-deflate, run flat out (unpaced). Node's zlib runs on
libuv's pool, 4 threads by default. 20 logical cores (i7-12700K), so 16 workers + pool threads oversubscribe the machine.

| UV_THREADPOOL_SIZE | impl | room-ticks/s | CPU µs per room-tick | thread ticks > 16.7 ms |
|---|---|---|---|---|
| 4 (default) | ts-node | 15471 | 236.6 | 12335 |
| 4 (default) | wasm-node | 20336 | 168.5 | 9332 |
| 16 | ts-node | 17854 | 255.4 | 9261 |
| 16 | wasm-node | 31295 | 184.2 | 3988 |

128 rooms at 60 Hz need 7,680 room-ticks/s: every row has 2–4x headroom in throughput; the late thread ticks are queueing behind the
shared compression pool under deliberate saturation, not a real-time measurement.
