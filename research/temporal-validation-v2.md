# Temporal validation v2 — research note

## Why this branch exists

The previous learning flow fitted factor multipliers and evaluated the candidate on the same resolved signal set. That was an in-sample comparison and did not establish generalization.

## Changes in this branch

- `lib/validation.ts`: deterministic chronological split (no shuffle), fit factor attribution on the older training segment, evaluate baseline/challenger on later holdout only.
- Label-overlap purge: training records whose outcomes settle at or after the holdout boundary are removed to avoid leaking the future across signal-resolution horizons.
- Candidate adoption is fail-closed: minimum training and holdout samples, required directional-accuracy margin, and no decline in holdout net-expectancy diagnostic.
- Default round-trip cost assumption is 0.20 percentage points, configurable at function call; rejection reasons are Arabic and returned in the profile.
- `lib/learning.ts`: active `learningProfileFor` now routes timestamped, resolved stored signals through temporal validation. It refuses adoption if signal or settlement timestamp coverage is incomplete. The old `learnCoin` remains explicitly an in-sample diagnostic, not the active gate.
- `app/api/engine/route.ts`: exposes `validationReason` per coin so abstention is explainable.
- Unit tests and a GitHub Actions workflow cover typecheck, validation tests, and production build.

## Interpretation limits

- 0.20% is a placeholder cost assumption, not calibrated actual venue fees or slippage. Net expectancy is only a directional diagnostic on recorded signal outcomes.
- This does not yet replay the entire engine, order lifecycle, same-candle stop/target conflicts, or position sizing. It is not a full profitability backtest.
- A holdout adoption decision is not a guarantee of profit or stable future performance. Use a fresh untouched future window for claims.
- If the holdout is too small or performance does not clear gates, weights remain inactive; that is a safe rejection, not evidence that the baseline is expert.
- No live exchange orders and no changes to `main` are included.

## Evidence required before any claim of improvement

1. CI typecheck, unit tests, and production build all pass.
2. Test report records train/holdout counts, split timestamp, baseline/challenger metrics, and cost assumption.
3. Further full-engine walk-forward replay with fees, slippage, and trade lifecycle constraints before any profitability statement.
