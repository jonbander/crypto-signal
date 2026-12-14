import {
  ADOPT_MARGIN,
  BASE_WEIGHTS,
  MAX_DRIFT,
  MIN_LEARN_SAMPLES,
  accuracyWith,
  attribute,
  effectiveWeights,
  type JudgedLike,
  type Multipliers,
  type WeightKey,
} from './learning';

export interface TimedJudgedSignal extends JudgedLike {
  time: number;
  exitTime: number;
}

export interface TemporalSplit<T> {
  train: T[];
  holdout: T[];
  splitTime: number | null;
}

export interface TemporalValidationReport {
  symbol: string;
  trainSamples: number;
  holdoutSamples: number;
  splitTime: number | null;
  baseAccuracy: number | null;
  candidateAccuracy: number | null;
  baseNetExpectancyPct: number | null;
  candidateNetExpectancyPct: number | null;
  candidateMultipliers: Multipliers | null;
  adopted: boolean;
  reason: string;
}

const MIN_HOLDOUT_SAMPLES = 8;

/** Ordered split with an embargo: training labels must have settled before holdout starts. */
export function chronologicalSplit<T extends { time: number; exitTime?: number }>(
  records: T[],
  holdoutRatio = 0.25,
): TemporalSplit<T> {
  if (!Number.isFinite(holdoutRatio) || holdoutRatio <= 0 || holdoutRatio >= 1) {
    throw new RangeError('holdoutRatio must be between 0 and 1');
  }
  const ordered = [...records].sort((a, b) => a.time - b.time);
  const cut = Math.floor(ordered.length * (1 - holdoutRatio));
  const holdout = ordered.slice(cut);
  const splitTime = cut > 0 && cut < ordered.length ? holdout[0].time : null;
  const earlier = ordered.slice(0, cut);
  // Purge outcomes whose resolution crosses into the holdout interval.
  const train = splitTime === null
    ? earlier
    : earlier.filter((record) => !Number.isFinite(record.exitTime) || (record.exitTime as number) < splitTime);
  return { train, holdout, splitTime };
}

function netExpectancy(
  signals: JudgedLike[],
  weights: Record<WeightKey, number>,
  roundTripCostPct: number,
): { expectancy: number | null; n: number } {
  let total = 0;
  let n = 0;
  for (const signal of signals) {
    if (!signal.factors || signal.status === 'open' || signal.pnlPct === undefined) continue;
    const actualDirection = signal.status === 'win'
      ? (signal.action === 'BUY' ? 1 : -1)
      : signal.status === 'loss'
        ? (signal.action === 'BUY' ? -1 : 1)
        : Math.abs(signal.pnlPct) < 0.1
          ? 0
          : (signal.pnlPct > 0 ? (signal.action === 'BUY' ? 1 : -1) : (signal.action === 'BUY' ? -1 : 1));
    if (!actualDirection) continue;
    const predicted = Math.sign(Object.keys(weights).reduce((sum, key) => {
      const k = key as WeightKey;
      return sum + weights[k] * signal.factors![k];
    }, 0));
    if (!predicted) continue;
    total += Math.abs(signal.pnlPct) * (predicted === actualDirection ? 1 : -1) - roundTripCostPct;
    n++;
  }
  return { expectancy: n ? Number((total / n).toFixed(4)) : null, n };
}

/** Fits multipliers on earlier data; all adoption gates use the later holdout only. */
export function validateLearningTemporally(
  symbol: string,
  records: TimedJudgedSignal[],
  holdoutRatio = 0.25,
  roundTripCostPct = 0.2,
): TemporalValidationReport {
  if (!Number.isFinite(roundTripCostPct) || roundTripCostPct < 0) {
    throw new RangeError('roundTripCostPct must be finite and non-negative');
  }
  const usable = records.filter((s) =>
    s.status !== 'open' && s.factors && Number.isFinite(s.time) && Number.isFinite(s.exitTime),
  );
  const split = chronologicalSplit(usable, holdoutRatio);
  const train = split.train;
  const holdout = split.holdout;

  const empty = (reason: string): TemporalValidationReport => ({
    symbol,
    trainSamples: train.length,
    holdoutSamples: holdout.length,
    splitTime: split.splitTime,
    baseAccuracy: accuracyWith(holdout, BASE_WEIGHTS).acc,
    candidateAccuracy: null,
    baseNetExpectancyPct: netExpectancy(holdout, BASE_WEIGHTS, roundTripCostPct).expectancy,
    candidateNetExpectancyPct: null,
    candidateMultipliers: null,
    adopted: false,
    reason,
  });

  if (train.length < MIN_LEARN_SAMPLES) return empty('عينات التدريب أقل من الحد الأدنى؛ لا يتم التعلم.');
  if (holdout.length < MIN_HOLDOUT_SAMPLES) return empty('عينة الاختبار اللاحق أصغر من الحد الأدنى؛ النتيجة غير كافية.');

  const { rel } = attribute(train);
  const multipliers: Multipliers = {};
  for (const k of Object.keys(BASE_WEIGHTS) as WeightKey[]) {
    const proposed = 1 + MAX_DRIFT * (rel[k] ?? 0);
    multipliers[k] = Number(Math.max(1 - MAX_DRIFT, Math.min(1 + MAX_DRIFT, proposed)).toFixed(3));
  }
  const candidateWeights = effectiveWeights(multipliers);
  const baseHoldout = accuracyWith(holdout, BASE_WEIGHTS);
  const candidateHoldout = accuracyWith(holdout, candidateWeights);
  const baseNet = netExpectancy(holdout, BASE_WEIGHTS, roundTripCostPct);
  const candidateNet = netExpectancy(holdout, candidateWeights, roundTripCostPct);

  const enoughEvaluation = baseHoldout.n >= MIN_HOLDOUT_SAMPLES &&
    candidateHoldout.n >= MIN_HOLDOUT_SAMPLES &&
    baseNet.n >= MIN_HOLDOUT_SAMPLES &&
    candidateNet.n >= MIN_HOLDOUT_SAMPLES;
  const accuracyImproved = candidateHoldout.acc !== null &&
    baseHoldout.acc !== null &&
    candidateHoldout.acc > baseHoldout.acc + ADOPT_MARGIN;
  const expectancyNotWorse = candidateNet.expectancy !== null &&
    baseNet.expectancy !== null &&
    candidateNet.expectancy >= baseNet.expectancy;
  const adopted = enoughEvaluation && accuracyImproved && expectancyNotWorse;

  return {
    symbol,
    trainSamples: train.length,
    holdoutSamples: holdout.length,
    splitTime: split.splitTime,
    baseAccuracy: baseHoldout.acc,
    candidateAccuracy: candidateHoldout.acc,
    baseNetExpectancyPct: baseNet.expectancy,
    candidateNetExpectancyPct: candidateNet.expectancy,
    candidateMultipliers: adopted ? multipliers : null,
    adopted,
    reason: !enoughEvaluation
      ? 'عدد التقييمات الصالحة في الاختبار اللاحق غير كافٍ.'
      : !accuracyImproved
        ? 'لم يتحقق هامش تحسن الدقة الاتجاهية المطلوب خارج التدريب.'
        : !expectancyNotWorse
          ? 'التوقع الصافي بعد التكلفة تراجع؛ رُفضت الأوزان.'
          : 'اجتاز المرشح شروط الاختبار اللاحق؛ لا يعني ذلك ضمان الربحية.',
  };
}
