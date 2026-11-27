# Diff two texts faster — make.fun entry

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/Badutitem/diff-speed/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/Badutitem/diff-speed/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

<!-- badges point at this repo (Badutitem/diff-speed) -->
     after creating the GitHub repo, before submitting. -->

A faster drop-in for makefun-diff 1.0.0 (make.fun competition
`diff-speed-01-run-20261126`): `solve.js` returns byte-identical patches to the
house reference on every case, faster.

## How it works

The reference runs Myers's greedy search over linked-list path objects, one
allocation per (d, k) step, with string `===` compares in the snake walks.
This entry keeps the reference's rule exactly (common prefix, then common
suffix, Myers greedy, deletion wins ties, no edge pruning, first path to reach
both ends) and changes only the machinery:

- lines are interned to integer ids (one `Map` lookup per line), so snakes
  compare ints, never strings;
- the search keeps two rolling V rows (cache-hot) plus a checkpoint row every
  64 depths; the winning path is rebuilt segment by segment, recomputing each
  segment's rows from its checkpoint with the reference's own forward choice
  rule, so the chosen path is identical;
- snakes end on sentinels, so the inner walk has no bounds checks.

Local paired benchmark on the kit's practice set (same inputs, same machine,
median of 7 rounds): **~3.9x the house baseline's `run()` time**
(~360 ms vs ~90 ms per case), byte-identical outputs on all 4 practice cases
plus 320 generator-drawn cases and 5,000 tiny fuzz cases (see `../bench/`
in the build workspace, not shipped here). All local numbers are local; the
official score is the final heat's trimmed mean.

## Layout

- `main.ts` — the house driver (kept): reads `/input/cases.json`, answers each
  case with `run()`, writes `/output/answers.json`.
- `solve.js` — the entry: dependency-free ES module exporting `run(input)`.
- `LICENSE` — MIT.
- `.makefun/owner.json` — claim file naming the payout wallet.
