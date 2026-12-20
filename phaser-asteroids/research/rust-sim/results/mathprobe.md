# Math probe: which implementation each runtime matches

## node
```
target: x86_64 windows
| case | samples | alt (sin/cos: glibc port; others: Rust std) mismatches | hh-sim jsmath mismatches | max ulp (libm) |
|---|---|---|---|---|
| sin(degToRad(game angle)) | 200000 | 6567 | 0 | 0 |
| cos(degToRad(game angle)) | 200000 | 6745 | 0 | 0 |
| sin(degToRad(integer deg)) | 200000 | 6917 | 0 | 0 |
| cos(degToRad(integer deg)) | 200000 | 7790 | 0 | 0 |
| sin(wide random) | 200000 | 6704 | 0 | 0 |
| cos(wide random) | 200000 | 6649 | 0 | 0 |
| atan2(dy, dx) field deltas | 200000 | 35830 | 0 | 0 |
| atan2 tiny/axis | 200000 | 141 | 0 | 0 |
| exp(random) | 200000 | 18979 | 0 | 0 |
| exp(-2*dt) constants | 200000 | 0 | 0 | 0 |
| pow(0.85|0.95, random) | 200000 | 84 | 20353 | 1 |
|   first libm/v8-port mismatch: x=9.5e-1 y=2.259120904840529e0 v8=8.905840873159173e-1 (0x3fec7faa332b8415) got=8.905840873159172e-1 (0x3fec7faa332b8414) | | | | |
| pow(random, random) | 200000 | 83 | 19435 | 1 |
|   first libm/v8-port mismatch: x=4.250383933540434e0 y=-1.4315645974129438e1 v8=1.0084280633599198e-9 (0x3e11531d10063021) got=1.00842806335992e-9 (0x3e11531d10063022) | | | | |
| hypot field deltas | 200000 | 73863 | 0 | 0 |
| hypot small velocities | 200000 | 76422 | 0 | 0 |
(hypot column 'libm' is the V8 Kahan port, not libm::hypot)
```
## mathprobe-chrome
```
target: x86_64 windows
| case | samples | alt (sin/cos: glibc port; others: Rust std) mismatches | hh-sim jsmath mismatches | max ulp (libm) |
|---|---|---|---|---|
| sin(degToRad(game angle)) | 200000 | 270 | 6625 | 1 |
|   first libm/v8-port mismatch: x=6.934921145244677e0 y=0e0 v8=6.06567365849027e-1 (0x3fe368fff6e48edb) got=6.065673658490269e-1 (0x3fe368fff6e48eda) | | | | |
| cos(degToRad(game angle)) | 200000 | 301 | 6770 | 1 |
|   first libm/v8-port mismatch: x=5.524383723727877e0 y=0e0 v8=7.256611048980902e-1 (0x3fe7389da330875b) got=7.256611048980901e-1 (0x3fe7389da330875a) | | | | |
| sin(degToRad(integer deg)) | 200000 | 1189 | 7058 | 1 |
|   first libm/v8-port mismatch: x=1.0332349171806431e1 y=0e0 v8=-7.880107536067219e-1 (0xbfe9376253f463d1) got=-7.88010753606722e-1 (0xbfe9376253f463d2) | | | | |
| cos(degToRad(integer deg)) | 200000 | 157 | 7633 | 1 |
|   first libm/v8-port mismatch: x=2.3736477827122884e0 y=0e0 v8=-7.193398003386512e-1 (0xbfe704d4e6a54d39) got=-7.193398003386513e-1 (0xbfe704d4e6a54d3a) | | | | |
| sin(wide random) | 200000 | 331 | 6787 | 1 |
|   first libm/v8-port mismatch: x=6.938940333202481e4 y=0e0 v8=-8.656224408974269e-1 (0xbfebb32dd54ad20e) got=-8.65622440897427e-1 (0xbfebb32dd54ad20f) | | | | |
| cos(wide random) | 200000 | 295 | 6720 | 1 |
|   first libm/v8-port mismatch: x=9.248960926197469e5 y=0e0 v8=2.180623746999761e-1 (0x3fcbe977c7e9890f) got=2.1806237469997614e-1 (0x3fcbe977c7e98910) | | | | |
| atan2(dy, dx) field deltas | 200000 | 194 | 35874 | 1 |
|   first libm/v8-port mismatch: x=1.1709309455007315e3 y=-6.656531626358628e1 v8=1.6275834058859404e0 (0x3ffa0a94e5bcadb4) got=1.6275834058859406e0 (0x3ffa0a94e5bcadb5) | | | | |
| atan2 tiny/axis | 200000 | 109 | 250 | 1 |
|   first libm/v8-port mismatch: x=-7.673518382944167e-10 y=8.583949645981193e-2 v8=-8.939379539040902e-9 (0xbe433279d2e338ba) got=-8.939379539040903e-9 (0xbe433279d2e338bb) | | | | |
| exp(random) | 200000 | 963 | 19522 | 1 |
|   first libm/v8-port mismatch: x=-3.232902230229229e1 y=0e0 v8=9.113475046683768e-15 (0x3d04858f88d2cc13) got=9.113475046683767e-15 (0x3d04858f88d2cc12) | | | | |
| exp(-2*dt) constants | 200000 | 0 | 0 | 0 |
| pow(0.85|0.95, random) | 200000 | 84 | 20353 | 1 |
|   first libm/v8-port mismatch: x=9.5e-1 y=2.259120904840529e0 v8=8.905840873159173e-1 (0x3fec7faa332b8415) got=8.905840873159172e-1 (0x3fec7faa332b8414) | | | | |
| pow(random, random) | 200000 | 83 | 19435 | 1 |
|   first libm/v8-port mismatch: x=4.250383933540434e0 y=-1.4315645974129438e1 v8=1.0084280633599198e-9 (0x3e11531d10063021) got=1.00842806335992e-9 (0x3e11531d10063022) | | | | |
| hypot field deltas | 200000 | 73863 | 0 | 0 |
| hypot small velocities | 200000 | 76422 | 0 | 0 |
(hypot column 'libm' is the V8 Kahan port, not libm::hypot)
```
## mathprobe-firefox
```
target: x86_64 windows
| case | samples | alt (sin/cos: glibc port; others: Rust std) mismatches | hh-sim jsmath mismatches | max ulp (libm) |
|---|---|---|---|---|
| sin(degToRad(game angle)) | 200000 | 6204 | 4699 | 1 |
|   first libm/v8-port mismatch: x=-5.47167106951996e0 y=0e0 v8=7.25330408100025e-1 (0x3fe735e81db2afa5) got=7.253304081000251e-1 (0x3fe735e81db2afa6) | | | | |
| cos(degToRad(game angle)) | 200000 | 6376 | 4707 | 1 |
|   first libm/v8-port mismatch: x=5.524383723727877e0 y=0e0 v8=7.256611048980902e-1 (0x3fe7389da330875b) got=7.256611048980901e-1 (0x3fe7389da330875a) | | | | |
| sin(degToRad(integer deg)) | 200000 | 7972 | 5481 | 1 |
|   first libm/v8-port mismatch: x=-4.4331363000655974e0 y=0e0 v8=9.61261695938319e-1 (0x3feec2a7e35e7b81) got=9.612616959383189e-1 (0x3feec2a7e35e7b80) | | | | |
| cos(degToRad(integer deg)) | 200000 | 8442 | 4320 | 1 |
|   first libm/v8-port mismatch: x=-3.735004599267865e0 y=0e0 v8=-8.290375725550417e-1 (0xbfea8779cda8eea5) got=-8.290375725550418e-1 (0xbfea8779cda8eea6) | | | | |
| sin(wide random) | 200000 | 6330 | 4598 | 1 |
|   first libm/v8-port mismatch: x=5.92144378926605e5 y=0e0 v8=-9.601713241672313e-1 (0xbfeeb9b9367b5e65) got=-9.601713241672312e-1 (0xbfeeb9b9367b5e64) | | | | |
| cos(wide random) | 200000 | 6253 | 4578 | 1 |
|   first libm/v8-port mismatch: x=-6.625563148409128e5 y=0e0 v8=7.600643901112748e-1 (0x3fe852728e4c3a41) got=7.600643901112749e-1 (0x3fe852728e4c3a42) | | | | |
| atan2(dy, dx) field deltas | 200000 | 35830 | 0 | 0 |
| atan2 tiny/axis | 200000 | 141 | 0 | 0 |
| exp(random) | 200000 | 18979 | 0 | 0 |
| exp(-2*dt) constants | 200000 | 0 | 0 | 0 |
| pow(0.85|0.95, random) | 200000 | 0 | 20269 | 1 |
|   first libm/v8-port mismatch: x=9.5e-1 y=2.259120904840529e0 v8=8.905840873159173e-1 (0x3fec7faa332b8415) got=8.905840873159172e-1 (0x3fec7faa332b8414) | | | | |
| pow(random, random) | 200000 | 0 | 19352 | 1 |
|   first libm/v8-port mismatch: x=4.250383933540434e0 y=-1.4315645974129438e1 v8=1.0084280633599198e-9 (0x3e11531d10063021) got=1.00842806335992e-9 (0x3e11531d10063022) | | | | |
| hypot field deltas | 200000 | 22144 | 71552 | 2 |
|   first libm/v8-port mismatch: x=1.1872395037673414e3 y=1.0201272550970316e3 v8=1.565310594066726e3 (0x4098753e0c5efbae) got=1.5653105940667263e3 (0x4098753e0c5efbaf) | | | | |
| hypot small velocities | 200000 | 22202 | 74370 | 2 |
|   first libm/v8-port mismatch: x=7.96703092288226e-6 y=6.118063167668879e-12 v8=7.967030922884608e-6 (0x3ee0b544646f1acc) got=7.96703092288461e-6 (0x3ee0b544646f1acd) | | | | |
(hypot column 'libm' is the V8 Kahan port, not libm::hypot)
```
