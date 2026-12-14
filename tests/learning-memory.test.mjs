import test from 'node:test';
import assert from 'node:assert/strict';
import { applyLossMemory, contextSimilarity, recordOutcome, sanitizeMemory } from '../lib/learning-memory.mjs';

const context = { score: 0.62, agreement: 0.82, atrRatio: 1.1, trend: 'up', momentum: 'positive', action: 'BUY' };
const seed = { version: 1, updatedAt: 0, records: [] };
const loss = (id, status = 'loss') => ({ id, symbol: 'DOGEUSDT', action: 'BUY', status, pnlPct: status === 'loss' ? -1 : 0.8, exitTime: 1700000000000, reason: 'stop loss', context });

test('normalizes and bounds context values', () => {
  const sim = contextSimilarity(context, { ...context, score: 999, agreement: -3 });
  assert.ok(sim >= 0 && sim <= 1);
  assert.equal(contextSimilarity(context, context), 1);
});

test('records resolved outcomes idempotently and classifies loss', () => {
  let memory = recordOutcome(seed, loss('trade-1'));
  memory = recordOutcome(memory, loss('trade-1'));
  assert.equal(memory.records.length, 1);
  assert.equal(memory.records[0].lossReason, 'stop_hit');
  assert.equal(memory.records[0].status, 'loss');
});

test('loss memory abstains only after minimum similar adverse evidence', () => {
  let memory = seed;
  for (let i = 0; i < 3; i++) memory = recordOutcome(memory, loss('loss-' + i));
  const result = applyLossMemory(memory, { symbol: 'DOGEUSDT', action: 'BUY', context });
  assert.equal(result.blocked, true);
  assert.equal(result.action, 'WAIT');
  assert.equal(result.similarLosses, 3);
  assert.ok(result.adverseRate >= 0.7);
});

test('similar wins reduce adverse rate and prevent overblocking', () => {
  let memory = seed;
  for (let i = 0; i < 3; i++) memory = recordOutcome(memory, loss('loss-' + i));
  for (let i = 0; i < 5; i++) memory = recordOutcome(memory, loss('win-' + i, 'win'));
  const result = applyLossMemory(memory, { symbol: 'DOGEUSDT', action: 'BUY', context });
  assert.equal(result.blocked, false);
  assert.equal(result.action, 'BUY');
});

test('does not transfer loss patterns across symbols or opposite actions', () => {
  let memory = seed;
  for (let i = 0; i < 5; i++) memory = recordOutcome(memory, loss('loss-' + i));
  const result = applyLossMemory(memory, { symbol: 'BTCUSDT', action: 'SELL', context: { ...context, action: 'SELL' } });
  assert.equal(result.blocked, false);
  assert.equal(result.evidenceCount, 0);
});

test('sanitizes malformed memory records', () => {
  const valid = { ...loss('valid'), signalId: 'valid' };
  const clean = sanitizeMemory({ records: [{ signalId: 'x', action: 'BUY', status: 'oops' }, valid] });
  assert.equal(clean.records.length, 1);
});
