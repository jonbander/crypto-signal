# Contextual loss-memory experiment (v1)

Branch: `experiment/learning-loss-memory-v1`

## What is implemented

- `lib/learning-memory.mjs`: a small, deterministic retrieval-and-policy memory. Resolved outcomes are stored once per signal id; records are limited to 2,000.
- `lib/learning-memory.d.mts`: TypeScript declarations.
- `lib/memory.ts`: captures compact context at signal time, records finalized outcomes into `data/learning-memory.json`, and queries prior losses before creating a new signal.
- `app/api/market/route.ts` and `app/api/analyze/route.ts`: return the learned action and an audit summary (matched evidence, similar losses, adverse rate, and reason).
- The signal decision uses the last closed 15-minute candle rather than the potentially incomplete current candle.
- Simulated candles are not allowed to backfill, resolve, or create persistent signal records.
- Same-candle target/stop ambiguity is pessimistically resolved as a stop loss.
- Reset endpoint now validates symbol and supports resetting only that symbol's signal and loss-memory records.
- Node test suite: `npm run test:learning-memory`.

## Learning mechanism and gate

Context features are: direction score, indicator agreement, ATR ratio, price vs SMA50 trend, ROC10 momentum sign, symbol, and proposed action. Similarity is a weighted deterministic distance. Only records for the same symbol and same proposed action are considered.

A candidate is changed to `WAIT` only when there are at least 3 similar loss records and the similarity-weighted adverse rate is at least 70%. Similar wins and neutral outcomes count in the denominator, reducing overblocking. The API returns this decision's evidence so the gate is inspectable.

This is not weight training or a claim of general intelligence. It is an adaptive case-memory policy: the system reuses outcome evidence to alter future actions. Improvement must be demonstrated with time-separated out-of-sample evaluation.

## Known limitations / verification boundary

- `data/learning-memory.json` is filesystem persistence, matching the app's existing memory file. Serverless deployments with ephemeral or per-instance filesystems will not retain or share it; durable shared storage is a later requirement.
- Context uses a small number of indicators and does not yet classify richer market regimes (crash, orderly decline, squeeze, etc.).
- Historical backfill is not a clean holdout experiment. Do not use its aggregate accuracy as evidence of learning efficacy.
- Build/typecheck status must be taken from the branch's GitHub Actions run, not assumed from unit tests.
- No live orders are placed by this branch.

## Unit tests

Six focused tests cover context normalization, idempotent outcome capture, loss-based abstention, wins reducing overblocking, symbol/action isolation, and malformed-record sanitization.
