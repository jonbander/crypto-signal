import { validateLearningTemporally } from './validation';

/**
 * التدريب الوصفي: learnCoin يقيس ملاءمة داخل العينة فقط، ولا يثبت التحسن خارجها.
 * مسار التطبيق الفعلي learningProfileFor يمر عبر تحقق زمني منفصل ويغلق باب التبني عند نقص الأدلة.
 */
export interface FactorSnap {
  rsi: number;
  macd: number;
  ema: number;
  trend: number;
  bb: number;
  roc: number;
}

export const BASE_WEIGHTS = { rsi: 0.9, macd: 1.2, ema: 1.1, trend: 0.8, bb: 0.7, roc: 0.6 } as const;
export type WeightKey = keyof typeof BASE_WEIGHTS;
export type Multipliers = Partial<Record<WeightKey, number>>;

export const MIN_LEARN_SAMPLES = 12;
export const MAX_DRIFT = 0.35;
export const ADOPT_MARGIN = 0.02;
const CACHE_TTL = 10 * 60 * 1000;

export interface JudgedLike {
  action: 'BUY' | 'SELL';
  status: 'open' | 'win' | 'loss' | 'neutral';
  pnlPct?: number;
  factors?: FactorSnap;
  time?: number;
  exitTime?: number;
}

export interface LearningProfile {
  symbol: string;
  samples: number;
  adopted: boolean;
  accBase: number | null;
  accLearned: number | null;
  multipliers: Multipliers | null;
  reliability: Partial<Record<WeightKey, number>>;
  updatedAt: number;
  validationReason?: string;
}

function trueDirOf(sig: JudgedLike): number {
  const dir = sig.action === 'BUY' ? 1 : -1;
  if (sig.status === 'win') return dir;
  if (sig.status === 'loss') return -dir;
  if (sig.status === 'neutral' && sig.pnlPct !== undefined) {
    if (Math.abs(sig.pnlPct) < 0.1) return 0;
    return sig.pnlPct > 0 ? dir : -dir;
  }
  return 0;
}

export function weightedScore(factors: FactorSnap, weights: Record<WeightKey, number>): number {
  let wsum = 0;
  let ssum = 0;
  for (const k of Object.keys(weights) as WeightKey[]) {
    const s = factors[k];
    if (!isFinite(s)) continue;
    wsum += weights[k];
    ssum += weights[k] * s;
  }
  return wsum > 0 ? ssum / wsum : 0;
}

export function accuracyWith(sigs: JudgedLike[], weights: Record<WeightKey, number>): { acc: number | null; n: number } {
  let match = 0;
  let n = 0;
  for (const s of sigs) {
    if (!s.factors) continue;
    const t = trueDirOf(s);
    if (t === 0) continue;
    const p = weightedScore(s.factors, weights);
    if (Math.abs(p) < 0.05) continue;
    n++;
    if (Math.sign(p) === t) match++;
  }
  return { acc: n >= 5 ? match / n : null, n };
}

export function attribute(sigs: JudgedLike[]): {
  rel: Partial<Record<WeightKey, number>>;
  aligned: Record<WeightKey, number>;
  against: Record<WeightKey, number>;
} {
  const aligned = { rsi: 0, macd: 0, ema: 0, trend: 0, bb: 0, roc: 0 } as Record<WeightKey, number>;
  const against = { rsi: 0, macd: 0, ema: 0, trend: 0, bb: 0, roc: 0 } as Record<WeightKey, number>;
  for (const s of sigs) {
    if (!s.factors) continue;
    const t = trueDirOf(s);
    if (t === 0) continue;
    for (const k of Object.keys(aligned) as WeightKey[]) {
      const sc = s.factors[k];
      if (!isFinite(sc) || Math.abs(sc) < 0.15) continue;
      if (Math.sign(sc) === t) aligned[k]++;
      else if (Math.sign(sc) === -t) against[k]++;
    }
  }
  const rel: Partial<Record<WeightKey, number>> = {};
  for (const k of Object.keys(aligned) as WeightKey[]) {
    const total = aligned[k] + against[k];
    rel[k] = total >= 3 ? (aligned[k] - against[k]) / total : 0;
  }
  return { rel, aligned, against };
}

export function effectiveWeights(mult?: Multipliers | null): Record<WeightKey, number> {
  const out = {} as Record<WeightKey, number>;
  for (const k of Object.keys(BASE_WEIGHTS) as WeightKey[]) {
    out[k] = Number((BASE_WEIGHTS[k] * (mult?.[k] ?? 1)).toFixed(3));
  }
  return out;
}

/** In-sample diagnostic only. Never use this function alone to activate live weights. */
export function learnCoin(symbol: string, signals: JudgedLike[]): LearningProfile {
  const judged = signals.filter((s) => s.status !== 'open' && s.factors);
  const { rel } = attribute(judged);
  const base = accuracyWith(judged, BASE_WEIGHTS);
  const now = Date.now();
  if (judged.length < MIN_LEARN_SAMPLES) {
    return { symbol, samples: judged.length, adopted: false, accBase: base.acc, accLearned: null, multipliers: null, reliability: rel, updatedAt: now };
  }
  const mult: Multipliers = {};
  for (const k of Object.keys(rel) as WeightKey[]) {
    const m = 1 + MAX_DRIFT * (rel[k] ?? 0);
    mult[k] = Number(Math.max(1 - MAX_DRIFT, Math.min(1 + MAX_DRIFT, m)).toFixed(3));
  }
  const learned = accuracyWith(judged, effectiveWeights(mult));
  const adopted = learned.acc !== null && base.acc !== null && learned.acc > base.acc + ADOPT_MARGIN;
  return { symbol, samples: judged.length, adopted, accBase: base.acc, accLearned: learned.acc, multipliers: adopted ? mult : null, reliability: rel, updatedAt: now };
}

const cache = new Map<string, { profile: LearningProfile; ts: number }>();

/** Active profile: chronological train/holdout validation with label-overlap purge is fail-closed. */
export function learningProfileFor(symbol: string, signals: JudgedLike[], force = false): LearningProfile {
  const hit = cache.get(symbol);
  if (!force && hit && Date.now() - hit.ts < CACHE_TTL) return hit.profile;

  const judged = signals.filter((s) => s.status !== 'open' && s.factors);
  const fullyTimed = judged.length > 0 && judged.every((s) =>
    typeof s.time === 'number' && Number.isFinite(s.time) && typeof s.exitTime === 'number' && Number.isFinite(s.exitTime),
  );
  const now = Date.now();
  let profile: LearningProfile;

  if (fullyTimed) {
    const report = validateLearningTemporally(symbol, judged as Array<JudgedLike & { time: number; exitTime: number }>);
    profile = {
      symbol,
      samples: judged.length,
      adopted: report.adopted,
      accBase: report.baseAccuracy,
      accLearned: report.candidateAccuracy,
      multipliers: report.candidateMultipliers,
      reliability: attribute(judged).rel,
      updatedAt: now,
      validationReason: report.reason,
    };
  } else {
    profile = {
      symbol,
      samples: judged.length,
      adopted: false,
      accBase: accuracyWith(judged, BASE_WEIGHTS).acc,
      accLearned: null,
      multipliers: null,
      reliability: attribute(judged).rel,
      updatedAt: now,
      validationReason: 'تم رفض تفعيل الأوزان: الطوابع الزمنية للإشارة ووقت حسمها غير متوفرة.',
    };
  }

  cache.set(symbol, { profile, ts: Date.now() });
  return profile;
}
