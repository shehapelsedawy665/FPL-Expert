# Projection evidence

Every number here was produced by running the harness in this repository, on
public data, with the rules frozen between seasons. Nothing is tuned on the
season it is scored on.

## Data and split

- Seasons: 2020-21 to 2024-25 from the public Fantasy-Premier-League dataset
  (MIT licence). Local copy under `/tmp/fpl_seasons`.
- Scored seasons: 2022-23, 2023-24, 2024-25. Each one is held out: the
  projection used for it is fitted only on the other two.
- Rules (transfers, chips, squad shape) are fixed before the season and never
  read the season's results.

## Point-in-time check

`npx tsx scripts/simulate_seasons.ts --leakcheck` compares, for every gameweek,
the projection the manager would have seen with the results of that gameweek and
later removed. Worst difference across 38 gameweeks and all three seasons:
0.000000. A positive control that reads the future on purpose moves the same
projection by 0.92 to 2.65 points, so the check can see a leak when there is one.

## Model comparison, ten seeds, chips as shipped

| Season | Shipped projection | Feature model |
| --- | --- | --- |
| 2022-23 | 1638.9 | 1820.2 |
| 2023-24 | 1806.9 | 1857.4 |
| 2024-25 | 2052.6 | 2050.4 |

The feature model is a per-position ridge regression on 28 point-in-time
features (form windows, per-90 rates, xGI, minutes security, team form, fixture
difficulty, price, ownership movement, last season's rates). It wins on rank
correlation against actual points, 0.325 against 0.291 for the shipped
projection, and on mean absolute error, 2.13 against 2.26.

## Benchmarks

Two ownership benchmarks, both built from the same public data.

| Season | Crowd, re-picked free every week | Crowd, legal squad, one free transfer a week |
| --- | --- | --- |
| 2022-23 | 2247 | 1778 |
| 2023-24 | 2227 | 1860 |
| 2024-25 | 2336 | 2102 |

The first one is not a manager: it re-picks the fifteen most-owned players every
gameweek for free and ignores the 100.0m budget. It is useful only as an upper
bound on what the crowd's information is worth, never as a target.

Against the legal crowd-follower the model is level: mean 1909 against 1913.

The public dataset has one row per player per fixture, so a double gameweek gives
a player two rows in one round. Merge them before scoring anything: an earlier
version of this benchmark did not, and under-counted the crowd by about 175
points a season.

## Rejected: minutes-security split

A two-stage projection (probability of starting, times points given a start) is
well calibrated - players it rates 80-100% started 87.6% of the time - but does
not beat the single model: rank correlation 0.327 against 0.325, and through the
simulator it loses 45 points a season. The single model already carries minutes
and start share as features, so the split adds variance without information.
`scripts/minutes_model.ts` keeps the measurement; `--minutes` is off by default.

## Where the points actually go

2024-25, one season. Our eleven lost 49 points to the best eleven we could have
fielded from the same fifteen; our captain lost 160, because we captained Salah
almost every week and hit the squad's top scorer 16 times in 38. The captain gap
is hindsight, so most of it is not recoverable, but it says the remaining
headroom is in ceiling and fixture targeting, not in team selection.

## Reactive chips

No chip is tied to a gameweek. In the simulator each chip is scored from the
squad the manager holds that week and the chip fires only when its gain clears a
bar: triple captain 9 projected points, bench boost 12, wildcard rebuild 12 and
not before GW4, free hit when three or more of the eleven have no fixture.

Reactive rules scored 1812.6 / 1829.2 / 2081.7 against 1807.0 / 1811.4 / 2083.2
for fixed-week timing, so they are not better - they are the same within noise,
and they are the ones that ship because they are honest about what the manager
can know. Chip timing swings totals by about 250 points, which is larger than
every projection improvement measured here.
