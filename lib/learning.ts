/**
 * حلقة التدريب الذاتي — من نتائج الإشارات إلى أوزان محسّنة
 *
 * الدورة الكاملة:
 * 1) عند صدور كل إشارة تُخزَّن «لقطة» لدرجات المؤشرات الست لحظة القرار (factors)
 * 2) بعد حسم النتيجة (هدف/وقف) يُسند الفضول: أي مؤشر كان موافقاً للصواب وأيها خدع
 * 3) من هذا الإسناد تُقترح مضاعفات أوزان لكل مؤشر (انحراف محدود ±35% عن الأساس)
 * 4) قبل اعتماد الأوزان الجديدة تُعاد اختبارها على كل الإشارات المحسومة المخزنة
 *    (champion/challenger): لا تعتمد إلا إذا تفوقت على الأوزان الأساسية بهامش واضح
 *
 * حواجز الأمان ضد التعلم الخاطئ:
 * - حد أدنى من العينات المحسومة قبل أي تعديل
 * - انحراف صغير ومحدود عن الأوزان الأساسية
 * - التحقق بالنتائج الفعلية وليس بالتوافق النظري
 */

export interface FactorSnap {
  rsi: number;
  macd: number;
  ema: number;
  trend: number;
  bb: number;
  roc: number;
}

// الأوزان الأساسية — نقطة الانطلاق التي يتعلم النموذج حولها
export const BASE_WEIGHTS = { rsi: 0.9, macd: 1.2, ema: 1.1, trend: 0.8, bb: 0.7, roc: 0.6 } as const;
export type WeightKey = keyof typeof BASE_WEIGHTS;
export type Multipliers = Partial<Record<WeightKey, number>>;

export const MIN_LEARN_SAMPLES = 12; // حد أدنى من الإشارات المحسومة قبل أي تعديل
export const MAX_DRIFT = 0.35; // أقصى انحراف مسموح للأوزان عن الأساس (±35%)
export const ADOPT_MARGIN = 0.02; // هامش التفوق المطلوب (2 نقطة مئوية) لاعتماد الأوزان الجديدة
const CACHE_TTL = 10 * 60 * 1000;

export interface JudgedLike {
  action: 'BUY' | 'SELL';
  status: 'open' | 'win' | 'loss' | 'neutral';
  pnlPct?: number;
  factors?: FactorSnap;
}

export interface LearningProfile {
  symbol: string;
  samples: number; // عدد الإشارات المحسومة المستخدمة في التعلم
  adopted: boolean; // هل الأوزان المتعلمة نشطة على هذه العملة؟
  accBase: number | null; // دقة اتجاهية للأوزان الأساسية على نفس العينة
  accLearned: number | null; // دقة اتجاهية للأوزان المقترحة
  multipliers: Multipliers | null;
  reliability: Partial<Record<WeightKey, number>>; // إسناد أداء كل مؤشر (-1..+1)
  updatedAt: number;
}

const R2 = (x: number) => Number(x.toFixed(2));

/** اتجاه السوق الصحيح من نتيجة الإشارة: +1 = صعود كان صح، -1 = هبوط كان صح، 0 = غير محسوم */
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

/** الدرجة الموزونة من لقطة عوامل بمجموعة أوزان معينة */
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

/** دقة اتجاهية: هل إشارة الدرجات الموزونة تطابق اتجاه السوق الصحيح؟ */
export function accuracyWith(
  sigs: JudgedLike[],
  weights: Record<WeightKey, number>
): { acc: number | null; n: number } {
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

/** إسناد الأداء: لكل مؤشر كم مرة أشار بالاتجاه الصحيح مقابل الخاطئ */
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

/** الأوزان الفعلية بعد تطبيق المضاعفات */
export function effectiveWeights(mult?: Multipliers | null): Record<WeightKey, number> {
  const out = {} as Record<WeightKey, number>;
  for (const k of Object.keys(BASE_WEIGHTS) as WeightKey[]) {
    out[k] = Number((BASE_WEIGHTS[k] * (mult?.[k] ?? 1)).toFixed(3));
  }
  return out;
}

/** تعلم عملة واحدة: إسناد -> مضاعفات محدودة -> تحقق champion/challenger */
export function learnCoin(symbol: string, signals: JudgedLike[]): LearningProfile {
  const judged = signals.filter((s) => s.status !== 'open' && s.factors);
  const { rel } = attribute(judged);
  const base = accuracyWith(judged, BASE_WEIGHTS);
  const now = Date.now();

  if (judged.length < MIN_LEARN_SAMPLES) {
    return {
      symbol,
      samples: judged.length,
      adopted: false,
      accBase: base.acc,
      accLearned: null,
      multipliers: null,
      reliability: rel,
      updatedAt: now,
    };
  }

  // مضاعفات مقترحة من الإسناد — انحراف صغير ومحدود
  const mult: Multipliers = {};
  for (const k of Object.keys(rel) as WeightKey[]) {
    const m = 1 + MAX_DRIFT * (rel[k] ?? 0);
    mult[k] = Number(Math.max(1 - MAX_DRIFT, Math.min(1 + MAX_DRIFT, m)).toFixed(3));
  }

  const learned = accuracyWith(judged, effectiveWeights(mult));
  // champion/challenger: الأوزان الجديدة لا تعتمد إلا إذا تفوقت فعلياً على الأساس
  const adopted =
    learned.acc !== null && base.acc !== null && learned.acc > base.acc + ADOPT_MARGIN;

  return {
    symbol,
    samples: judged.length,
    adopted,
    accBase: base.acc,
    accLearned: learned.acc,
    multipliers: adopted ? mult : null,
    reliability: rel,
    updatedAt: now,
  };
}

// تخزين مؤقت قصير لتفادي إعادة الحساب مع كل استعلام
const cache = new Map<string, { profile: LearningProfile; ts: number }>();

/** ملف تعريف التعلم لعملة (مع تخزين مؤقت 10 دقائق) */
export function learningProfileFor(
  symbol: string,
  signals: JudgedLike[],
  force = false
): LearningProfile {
  const hit = cache.get(symbol);
  if (!force && hit && Date.now() - hit.ts < CACHE_TTL) return hit.profile;
  const profile = learnCoin(symbol, signals);
  cache.set(symbol, { profile, ts: Date.now() });
  return profile;
}
