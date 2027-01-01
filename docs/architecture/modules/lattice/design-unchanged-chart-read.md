# Design: an unchanged chart is read with no process (body-waste-20270102 d4; not built)

## Today

`GET` of a chart (`readChart`) runs `lattice charts source` (K2) before it looks at the memo, so an unchanged chart still costs one process. The late-task notice (L32) runs one more K2 for every chart on each tick, seconds after the tick's own `charts list` (K1) answered the same tokens.

The child already holds these tokens: the kept K1 rows of `cli.mjs` (L6a), where every write through this child clears the written chart's token until it is read again.

## Change

- `cli.mjs` records when each chart's token was learned (K1 or K2, time the process was asked) and offers `held(ids)`: the tokens, only when **every** asked chart has one that is at most 60 s old, belongs to a chart that exists, and has no write since. Otherwise nothing.
- `readChart` asks `held` for the chart and the other charts its memo is linked to; if that gives nothing it runs K2 exactly as today.
- L32 asks `held` chart by chart and runs one K2 for the charts without one, if any.
- The refresh tick (open screens), writes, and every other caller are unchanged.

## What is seen differently

| Case | Effect |
|---|---|
| Write through this child (every seat, Owner action and module write) | none: the token is cleared at the start and end of the write |
| Write made outside this child (a CLI run beside the module; not a supported path) | opening a chart, and L32, can see it up to 60 s late. An open screen is not affected (the refresh tick still asks K2) |
| Chart removed outside this child | opening it answers the last snapshot for up to 60 s instead of 404 |
| Linked charts | a link this child already knows is covered by the linked chart's own token. A link made since the chart's last read can be up to 60 s late if the write of the other chart also moved this chart's token |
| Task finished during a sweep | L32 still does not tell it: that write cleared the token |

Apps and other modules see no difference in normal operation, so no app contract changes.

## Figures before (production container, 2027-01-02 00:31 JST, 180 s, `/proc` sampled every 0.1 s; short runs are undercounted)

| Process | Runs | CPU seconds |
|---|---|---|
| `charts source` (K2), all callers | 277 (215 of them with 5 charts or fewer) | 112.5 (79.6) |
| `charts list` (K1), all callers | 21 | 26.2 |

A second sample (Trony, `lattice.mjs` in the Body container, 180 s from 01:08:50 JST, every 30 ms): `charts source` 181 runs, peak 283 MB, 51.8 s wall in total. Local Bell (30 s windows, 01:05-01:15 JST): K2 30-45% of one core, 18 of 23 runs asking for one chart.

The change removes only the K2 of `GET` and L32. The K2 that reads a chart's token again after each write (`reread`), the refresh tick, `tasks.state` and the sweep stay. The share of `GET` in the K2 runs is not separated by these samples; the refresh tick, seat calls, `tasks.state` and the sweep also run K2. After: a chart opened again within 60 s with no write starts no K2, and an idle tick's L32 starts none.
