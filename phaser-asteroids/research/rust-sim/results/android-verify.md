Device: sdk_gphone64_x86_64, Android 15, x86_64, CPU 12th Gen Intel(R) Core(TM) i7-12700K (emulator-5580); host: win32 x64

| replay | ticks | verdict on host | same on device | host warm p50 ms | device warm p50 ms | device cold ms | device peak RSS MiB (heap MiB) |
|---|---|---|---|---|---|---|---|
| fixture-forged-claim | 19381 | invalid, score 34735 | yes | 22.9 | 105.4 | 106.9 | 15.1 (15.2) |
| fixture-game-over-reference | 19381 | valid, score 34735 | yes | 19.4 | 144.7 | 124.6 | 15.1 (15.2) |
| fixture-game-over-stress | 19528 | valid, score 24532 | yes | 19.9 | 106.4 | 130.8 | 15.2 (14.4) |
| fixture-stopped-early | 900 | invalid, score 575 | yes | 0.7 | 1.4 | 7.1 | 3.8 (0.5) |
| fixture-time-limit | 1800 | valid, score 945 | yes | 1.4 | 12.9 | 7.7 | 4.3 (1.0) |
| bot-longest | 45865 | valid, score 75399 | yes | 43.8 | 250.8 | 365.9 | 26.8 (31.0) |
| bot-longest-stress | 42870 | valid, score 70531 | yes | 39.6 | 194.5 | 201.1 | 26.1 (28.8) |
| bot-max-inputs | 39315 | valid, score 58289 | yes | 43.4 | 207.3 | 205.6 | 26.9 (30.9) |
| bot-typical | 11451 | valid, score 10411 | yes | 10.7 | 47.9 | 53.2 | 9.3 (7.7) |
| idle-short | 1305 | valid, score 0 | yes | 0.3 | 1.0 | 1.3 | 3.3 (0.1) |

All 10 verdicts identical on the device.
