Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0
frozen engine 1.2.0, 5 reference fixtures

| fixture | recorded (Node) | this browser | same result |
|---|---|---|---|
| forged-claim.json.gz | invalid, score 34735, 19381 ticks (Score mismatch: claimed 35735 but independently calculated 34735) | invalid, score 34735, 19381 ticks (Score mismatch: claimed 35735 but independently calculated 34735) (109 ms) | yes |
| game-over-reference.json.gz | valid, score 34735, 19381 ticks | valid, score 34735, 19381 ticks (69 ms) | yes |
| game-over-stress.json.gz | valid, score 24532, 19528 ticks | valid, score 24532, 19528 ticks (46 ms) | yes |
| stopped-early.json.gz | invalid, score 575, 900 ticks | invalid, score 575, 900 ticks (2 ms) | yes |
| time-limit.json.gz | valid, score 945, 1800 ticks | valid, score 945, 1800 ticks (4 ms) | yes |

all fixtures reproduce
