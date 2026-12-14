import test from 'node:test';
import assert from 'node:assert/strict';
import { chronologicalSplit, validateLearningTemporally } from '../lib/validation';
import type { TimedJudgedSignal } from '../lib/validation';

const factors = { rsi: 0.5, macd: 0.5, ema: 0.5, trend: 0.5, bb: 0.5, roc: 0.5 };
function sample(time: number, status: 'win' | 'loss' = 'win'): TimedJudgedSignal {
  return { time, exitTime: time + 0.1, action: 'BUY', status, pnlPct: status === 'win' ? 1 : -1, factors };
}

test('chronological split sorts and reserves later records for holdout', () => {
  const split = chronologicalSplit([sample(30), sample(10), sample(20), sample(40)], 0.25);
  assert.deepEqual(split.train.map((s) => s.time), [10, 20, 30]);
  assert.deepEqual(split.holdout.map((s) => s.time), [40]);
  assert.equal(split.splitTime, 40);
});

test('chronological split purges a training label settled at holdout boundary', () => {
  const split = chronologicalSplit([
    { time: 1, exitTime: 1.5 },
    { time: 2, exitTime: 2.5 },
    { time: 3, exitTime: 4 },
    { time: 4, exitTime: 4.5 },
  ], 0.25);
  assert.deepEqual(split.train.map((s) => s.time), [1, 2]);
  assert.deepEqual(split.holdout.map((s) => s.time), [4]);
});

test('chronological split rejects invalid ratios', () => {
  assert.throws(() => chronologicalSplit([sample(1)], 1));
  assert.throws(() => chronologicalSplit([sample(1)], 0));
});

test('validation refuses undersized data without adopting multipliers', () => {
  const report = validateLearningTemporally('DOGEUSDT', Array.from({ length: 10 }, (_, i) => sample(i + 1)));
  assert.equal(report.adopted, false);
  assert.equal(report.candidateMultipliers, null);
  assert.ok(report.reason.length > 0);
});

test('validation is deterministic and reports chronological holdout size', () => {
  const records = Array.from({ length: 40 }, (_, i) => sample(i + 1, i % 2 ? 'win' : 'loss'));
  const first = validateLearningTemporally('DOGEUSDT', records);
  const second = validateLearningTemporally('DOGEUSDT', records);
  assert.equal(first.adopted, second.adopted);
  assert.deepEqual(first.candidateMultipliers, second.candidateMultipliers);
  assert.equal(first.trainSamples, 30);
  assert.equal(first.holdoutSamples, 10);
});
