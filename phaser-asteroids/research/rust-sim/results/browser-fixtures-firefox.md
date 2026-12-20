Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0
frozen engine 1.2.0, 5 reference fixtures

| fixture | recorded (Node) | this browser | same result |
|---|---|---|---|
| forged-claim.json.gz | invalid, score 34735, 19381 ticks (Score mismatch: claimed 35735 but independently calculated 34735) | invalid, score 34735, 19381 ticks (Score mismatch: claimed 35735 but independently calculated 34735) (95 ms) | yes |
| game-over-reference.json.gz | valid, score 34735, 19381 ticks | valid, score 34735, 19381 ticks (74 ms) | yes |
| game-over-stress.json.gz | valid, score 24532, 19528 ticks | valid, score 24532, 19528 ticks (72 ms) | yes |
| stopped-early.json.gz | invalid, score 575, 900 ticks | invalid, score 575, 900 ticks (3 ms) | yes |
| time-limit.json.gz | valid, score 945, 1800 ticks | valid, score 945, 1800 ticks (7 ms) | yes |

all fixtures reproduce
