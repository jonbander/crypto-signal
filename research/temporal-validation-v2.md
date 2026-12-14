# Temporal validation v2 — research note

## Why this branch exists

The previous `learnCoin` flow derives factor multipliers and compares them against baseline accuracy on the same resolved signal set. That comparison is in-sample and is not evidence of out-of-sample improvement.

## New validation helper

`lib/validation.ts` adds:

- deterministic chronological split (no shuffling), with the later segment reserved as holdout;
- factor attribution and multiplier fitting only on the earlier training segment;
- comparison of baseline and candidate directional accuracy only on the holdout;
- a transparent round-trip cost parameter (default 0.20 percentage points) in the net-expectancy diagnostic;
- hard refusal to adopt when train or holdout evidence is too small, or when accuracy margin / net expectancy gates fail;
- explicit Arabic rejection reasons.

`tests/learning-validation.test.ts` checks chronological ordering, invalid split ratios, small-data abstention, and deterministic report behavior. CI is configured to run typecheck, these tests, and the production build.

## Important interpretation limits

- The 0.20% round-trip cost is a configurable assumption, not measured venue fees/slippage. Replace it with actual execution cost calibration before interpreting results.
- This helper validates factor-score direction on recorded signal outcomes; it does not replay the full engine and order lifecycle. It is not a profitability backtest.
- Existing `learnCoin` production profile is not replaced by this helper in this commit. This branch is a contained research implementation; live profile integration should only follow passing CI and a further review of the evaluation definition.
- No adoption on a holdout does not prove the baseline is good; it means the evidence is insufficient to support a challenger.
- No live exchange orders or main-branch changes are included.

## Acceptance gates

1. CI typecheck and unit tests pass.
2. Build succeeds.
3. A later integration commit connects the helper to profile generation only after these checks and the evaluation metric are independently reviewed.
4. Any claimed performance improvement requires a fresh untouched future window, sample counts, costs, and a comparison against baseline.
