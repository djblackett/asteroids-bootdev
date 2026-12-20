## Frozen 1.2.0 fixtures through the Rust verifier

| fixture | ticks | Rust result = recorded | Rust result = live TS |
|---|---|---|---|
| forged-claim | 19381 | yes | yes |
| game-over-reference | 19381 | yes | yes |
| game-over-stress | 19528 | yes | yes |
| stopped-early | 900 | yes | yes |
| time-limit | 1800 | yes | yes |

## Lockstep runs (full state digest after every tick)

| run | ticks | checks | score | game over | result |
|---|---|---|---|---|---|
| bot stress=false seed 2654435769 | 7251 | 7251 | 5570 | yes | identical |
| bot stress=true seed 1013904242 | 13610 | 13610 | 21995 | yes | identical |
| bot spin=true seed 3668340011 | 2001 | 2001 | 1740 | yes | identical |
| bot stress=false seed 2027808484 | 12797 | 12797 | 17008 | yes | identical |
| bot stress=true seed 387276957 | 15521 | 15521 | 20837 | yes | identical |
| bot spin=true seed 3041712726 | 1925 | 1925 | 2050 | yes | identical |
| bot stress=false seed 1401181199 | 18286 | 18286 | 15693 | yes | identical |
| bot stress=true seed 4055616968 | 14076 | 14076 | 14946 | yes | identical |
| bot spin=true seed 2415085441 | 2716 | 2716 | 2760 | yes | identical |
| bot stress=false seed 774553914 | 9849 | 9849 | 8696 | yes | identical |
| bot stress=true seed 3428989683 | 10510 | 10510 | 13519 | yes | identical |
| bot spin=true seed 1788458156 | 2810 | 2810 | 2655 | yes | identical |
| local 2P seed 2445500225 | 3296 | 3297 | 2725 | yes | identical |
| local 2P shared seed 397355436 | 2533 | 2534 | 3392 | yes | identical |
| local 2P ff seed 2644177943 | 3167 | 3168 | 2360 | yes | identical |
| local 2P seed 596033154 | 2398 | 2399 | 4335 | yes | identical |
| local 2P shared seed 2842855661 | 1503 | 1504 | 1730 | yes | identical |
| local 2P ff seed 794710872 | 1260 | 1261 | 1790 | yes | identical |
| local 2P seed 3041533379 | 3087 | 3088 | 2815 | yes | identical |
| local 2P shared seed 993388590 | 1850 | 1851 | 2140 | yes | identical |
| local 2P ff seed 3240211097 | 2630 | 2631 | 3565 | yes | identical |
| local 2P seed 1192066308 | 5917 | 5918 | 7557 | yes | identical |
| local 2P shared seed 3438888815 | 1681 | 1682 | 2015 | yes | identical |
| local 2P ff seed 1390744026 | 1751 | 1752 | 1350 | yes | identical |
| online co-op seed 3447547657 | 12504 | 12505 | 2465 | yes | identical |
| online co-op seed 2419070270 | 2601 | 2602 | 4585 | yes | identical |
| online co-op seed 1390592883 | 3694 | 3695 | 3650 | yes | identical |
| online co-op seed 362115496 | 2980 | 2981 | 1235 | yes | identical |
| online co-op seed 3628605405 | 13378 | 13379 | 7945 | yes | identical |
| online co-op seed 2600128018 | 4834 | 4835 | 1861 | yes | identical |
| online co-op seed 1571650631 | 4864 | 4865 | 10318 | yes | identical |
| online co-op seed 543173244 | 4897 | 4898 | 3430 | yes | identical |
| online co-op seed 3809663153 | 9010 | 9011 | 1140 | yes | identical |
| online co-op seed 2781185766 | 4199 | 4200 | 4002 | yes | identical |
| online co-op seed 1752708379 | 3225 | 3226 | 4850 | yes | identical |
| online co-op seed 724230992 | 1838 | 1839 | 640 | yes | identical |
| variable frames (pow-exact) seed 382889545 | 1240 | 1241 | 2685 | yes | identical |
| variable frames (pow-exact) seed 1051154808 | 1312 | 1313 | 835 | yes | identical |
| variable frames (pow-exact) seed 1719420071 | 791 | 792 | 635 | yes | identical |
| variable frames (pow-exact) seed 2387685334 | 948 | 949 | 520 | yes | identical |
| variable frames (pow-exact) seed 3055950597 | 1059 | 1060 | 700 | yes | identical |
| variable frames (pow-exact) seed 3724215860 | 910 | 911 | 230 | yes | identical |

### Outside the contract: arbitrary frame times (Math.pow with any exponent)

| run | frames | checks | score | game over | result |
|---|---|---|---|---|---|
| arbitrary frames seed 4122375323 | 83 | 83 | 0 | no | DIVERGED at tick 82 |
    first: particles[32].vx: ts -15.60044912078875 (c02f336e11316637) / rust -15.600449120788753 (c02f336e11316638)
| arbitrary frames seed 202169420 | 27 | 27 | 0 | no | DIVERGED at tick 26 |
    first: particles[6].vx: ts 15.772729595163698 (402f8ba336a7c241) / rust 15.7727295951637 (402f8ba336a7c242)
| arbitrary frames seed 576930813 | 79 | 79 | 0 | no | DIVERGED at tick 78 |
    first: particles[33].vx: ts -22.208903003947533 (c036357aaad1fda6) / rust -22.208903003947537 (c036357aaad1fda7)
| arbitrary frames seed 951692206 | 14 | 14 | 0 | no | DIVERGED at tick 13 |
    first: particles[4].vx: ts -7.624349196719335 (c01e7f556554c60e) / rust -7.624349196719337 (c01e7f556554c611)
| arbitrary frames seed 1326453599 | 32 | 32 | 0 | no | DIVERGED at tick 31 |
    first: particles[5].vy: ts -2.0596308740090135 (c0007a1fc06d9ad9) / rust -2.059630874009013 (c0007a1fc06d9ad8)
| arbitrary frames seed 1701214992 | 17 | 17 | 0 | no | DIVERGED at tick 16 |
    first: particles[2].vx: ts -5.469698369290824 (c015e0f89bfc5abf) / rust -5.469698369290826 (c015e0f89bfc5ac1)

## Adversarial and malformed replays (Rust verdict JSON = TypeScript verdict JSON)

110/110 identical verdicts (parse-error wording is allowed to differ; see report)

42 lockstep runs, 216709 ticks compared; no divergence
