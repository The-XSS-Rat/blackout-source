# Blackout balance report: Set 1 (step 4.4)

Gated: intermediate, 3/5/8 players, 1500 games per cell, seed 1. Mixed = starter players vs full GM deck (also inside 40-60% here). Beginner and advanced: 300 games per cell, reported only.

Numbers changed (content only): player fix dmg beginner normals x1.3 (synthetic-monitor, purge-the-cache, flush-the-dns-cache, correct-the-subnet-mask untouched: tests pin them), intermediate x0.9, advanced x0.77, rare/ultra a further x0.9, anycast-failover dmg 14->16; GM snag def intermediate x0.8, advanced x0.78, rare/ultra x0.78; balance.yaml gmBudgetPerPlayerAbove5 3->1, hpPctPerPlayerAbove5 25->20, hpPctPerPlayerBelow5 22->18.

## Intermediate (gated)

| Players | Difficulty | Scenario | Win rate | Avg rotations | Gate |
| --- | --- | --- | --- | --- | --- |
| 3 | intermediate | starter | 48.3% | 7.96 | pass |
| 3 | intermediate | full | 41.3% | 8.23 | pass |
| 3 | intermediate | mixed | 45.0% | 8.15 | n/a |
| 5 | intermediate | starter | 54.5% | 7.92 | pass |
| 5 | intermediate | full | 55.3% | 7.61 | pass |
| 5 | intermediate | mixed | 46.9% | 8.29 | n/a |
| 8 | intermediate | starter | 55.9% | 8.26 | pass |
| 8 | intermediate | full | 43.3% | 8.39 | pass |
| 8 | intermediate | mixed | 44.5% | 8.72 | n/a |

## Beginner and advanced (reported)

| Players | Difficulty | Scenario | Win rate | Avg rotations | Gate |
| --- | --- | --- | --- | --- | --- |
| 3 | beginner | starter | 68.7% | 7.45 | FAIL |
| 3 | beginner | full | 45.3% | 8.28 | pass |
| 3 | beginner | mixed | 44.7% | 8.54 | n/a |
| 5 | beginner | starter | 74.3% | 7.47 | FAIL |
| 5 | beginner | full | 62.7% | 7.51 | FAIL |
| 5 | beginner | mixed | 58.3% | 8.17 | n/a |
| 8 | beginner | starter | 76.3% | 7.84 | FAIL |
| 8 | beginner | full | 58.7% | 8.06 | pass |
| 8 | beginner | mixed | 53.7% | 8.60 | n/a |
| 3 | advanced | starter | 39.0% | 8.52 | FAIL |
| 3 | advanced | full | 45.3% | 8.01 | pass |
| 3 | advanced | mixed | 30.3% | 8.75 | n/a |
| 5 | advanced | starter | 52.7% | 8.24 | pass |
| 5 | advanced | full | 57.7% | 7.37 | pass |
| 5 | advanced | mixed | 25.3% | 9.05 | n/a |
| 8 | advanced | starter | 49.0% | 8.56 | pass |
| 8 | advanced | full | 47.7% | 7.90 | pass |
| 8 | advanced | mixed | 35.7% | 9.01 | n/a |
