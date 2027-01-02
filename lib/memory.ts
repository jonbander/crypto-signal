import { promises as fs } from 'fs';
import path from 'path';
import type { Candle, Indicators } from './indicators';
import { computeAll } from './indicators';
import { decideAt, BUY_TH, type Decision, type Verdict } from './engine';
import type { FactorSnap } from './learning';
import {
  BASE_WEIGHTS,
  MAX_DRIFT,
  MIN_LEARN_SAMPLES,
  ADOPT_MARGIN,
} from './learning';
import { STRATEGY_VALIDATION } from './strategy';
import type { Regime4h } from './regime';
import { calibrateEv, walkForwardGate, type GateSample, type GateReport, type GateVerdict } from './gate';
import { deriveInsights, measuredConfidence, severityAr, areaAr, type InsightState } from './insight';
import { getKlines, lastSourceOf } from './binance';
import { COINS, coinDecimals } from './coins';

/**
 * الذاكرة المتراكمة للنموذج:
 * - كل إشارة شراء/بيع تُسجّل لحظة صدورها (دخول / هدف / وقف / ثقة)
 * - مع كل إشارة تُخزّن «لقطة» درجات المؤشرات الست لحظة القرار (factors)
 *   وسياق الهبوط لحظتها (فرصة أم انهيار) — وهي مادة حلقة التدريب الذاتي
 * - تُقيّم الإشارة لاحقاً من حركة السعر الفعلية على مدى 8 شموع (ساعتان على إطار 15 دقيقة)
 *   مع قياس أقصى ارتفاع favorable وأقصى هبوط adverse خلال الأفق (MFE/MAE)
 * - تصنيف سياق الهبوط نفسه يُقيّم: هل «فرصة صحية» ارتدت فعلاً؟ هل «انهيار» استمر؟ (dropOk)
 * - الخسارة نفسها تُشرّح بعد خروج الوقف (afterLoss): فرصة حقيقية أم هبوط حاد أم تدهور أم تشوش
 * - دقة العملة = نسبة الإشارات الصحيحة -> تُحوّل إلى درجة ثقة (trust)
 */

export type SignalStatus = 'open' | 'win' | 'loss' | 'neutral';

/** سياق الهبوط لحظة إصدار الإشارة (لقطة من مصنف فرصة/انهيار) */
export interface SignalCtx {
  verdict: string;
  score: number;
  dropAtr: number;
  dropPct: number;
  volumeRatio: number;
}

export interface MemSignal {
  id: string;
  symbol: string;
  action: 'BUY' | 'SELL';
  time: number;
  entry: number;
  target: number;
  stop: number;
  conf: number; // ثقة لحظة الإصدار
  status: SignalStatus;
  exitTime?: number;
  exitPrice?: number;
  pnlPct?: number;
  reason?: string;
  factors?: FactorSnap; // لقطة درجات المؤشرات لحظة القرار
  ctx?: SignalCtx; // لقطة سياق الهبوط لحظة القرار
  mfe?: number; // أقصى حركة مؤيدة % خلال الأفق
  mae?: number; // أقصى حركة معاكسة % خلال الأفق
  dropOk?: boolean; // هل صدق تصنيف سياق الهبوط بعد الحسم؟
  regime4h?: Regime4h; // نظام 4 ساعات لحظة الإصدار (بوابة الاتجاه الأعلى)
  ev?: number; // التوقع الصافي المتوقع لحظة التسجيل (من معايرة السجل المحسوم قبله)
  gate?: GateVerdict; // حكم بوابة التوقع الصافي لحظة التسجيل — يُسجل دائماً للقياس المضاد
  confAdj?: number; // الثقة المعايرة (طبقة الفهم): احتمال النجاح المقيس من السجل المحسوم قبل الإصدار
  stopExp?: StopExpGroup; // مجموعة تجربة توسيع الوقف: S0 أساس 1.5×ATR · S1 موسّع 1.75×ATR — بلا وسم = ما قبل التجربة
  vzpBucket?: VzpBucket; // تجربة مناطق القيمة: فئة قرب الدخول من POC لحظة التسجيل (NEAR/MID/FAR)
  vzpDistAtr?: number; // البعد عن POC بوحدات ATR لحظة التسجيل — الدليل الخام لفئة الوسم
  afterLoss?: LossPostmortem; // تشريح الخسارة: ماذا حدث فعلاً بعد خروج الوقف؟
}

/** دلو معايرة الثقة: نطاق ثقة معلنة مقابل دقتها الفعلية */
export interface CalibBucket {
  label: string;
  n: number;
  acc: number | null;
}

export interface RegimeGroupAcc {
  n: number;
  acc: number | null;
}

/** نطاقات المعايرة — ثابتة للجميع لتكون المقارنة عبر الزمن موثوقة */
const CALIB_BUCKETS = [
  { label: 'أقل من 50', lo: 0, hi: 50 },
  { label: '50–70', lo: 50, hi: 70 },
  { label: '70–85', lo: 70, hi: 85 },
  { label: '85 فأكثر', lo: 85, hi: 1000 },
] as const;

/**
 * معايرة الثقة (فكرة meta-labeling في أدبيات التعلم الآلي المالي):
 * الثقة المعلنة بلا رصد لدقتها الفعلية مجرد رقم — الخبير يقيس هل نطاق 85%
 * يصدق فعلاً أكثر من نطاق 55%؟ هذه الدالة تجيب، وتغذي جدول المعايرة في MEMORY.md
 * وستستخدم لاحقاً لتعديل عتبات الدخول لكل نطاق إذا كشف التحيز.
 */
function calibrationOf(signals: MemSignal[]): CalibBucket[] {
  return CALIB_BUCKETS.map((b) => {
    const inB = signals.filter(
      (s) => (s.status === 'win' || s.status === 'loss') && s.conf >= b.lo && s.conf < b.hi
    );
    const wins = inB.filter((s) => s.status === 'win').length;
    return { label: b.label, n: inB.length, acc: inB.length >= 3 ? wins / inB.length : null };
  });
}

/** دقة الإشارات حسب توافقها مع نظام 4 ساعات (مع الاتجاه / عكسه / بلا حكم) */
function regimeAccOf(signals: MemSignal[]): {
  aligned: RegimeGroupAcc;
  counter: RegimeGroupAcc;
  none: RegimeGroupAcc;
} {
  const grp = (mode: 'aligned' | 'counter' | 'none'): RegimeGroupAcc => {
    const inG = signals.filter((s) => {
      if (s.status !== 'win' && s.status !== 'loss') return false;
      const r = s.regime4h;
      if (!r || r === 'FLAT') return mode === 'none';
      const aligned = (s.action === 'BUY' && r === 'LONG') || (s.action === 'SELL' && r === 'SHORT');
      return mode === 'aligned' ? aligned : !aligned;
    });
    const wins = inG.filter((s) => s.status === 'win').length;
    return { n: inG.length, acc: inG.length >= 3 ? wins / inG.length : null };
  };
  return { aligned: grp('aligned'), counter: grp('counter'), none: grp('none') };
}

/** ختم مصدر البيانات لكل عملة — يجعل قدم كل شريحة ذاكرة معروفة صراحة */
export interface CoinSyncMeta {
  at: number; // لحظة آخر تحديث ناجح للعملة
  provider: string; // المصدر الفعلي ('binance' | 'binance-vision' | 'bybit')
}

export interface CoinMemory {
  lastAction: string; // آخر حالة للنموذج (لتفادي تكرار الإشارة)
  signals: MemSignal[];
  /** ختم آخر مزامنة ناجحة — غيابه يعني أن العملة لم تُحدّث بعد من هذه الدورة */
  sync?: CoinSyncMeta;
}

export interface MemoryFile {
  version: 1;
  updatedAt: number;
  /** بطاقة ارتباط الذاكرة بالنموذج — تُكتب داخل الملف ليصبح مرجعاً موثقاً */
  model?: MemoryModelMeta;
  /** آخر حالة فهم استنتجها النموذج من ذاكرته (طبقة الفهم — lib/insight.ts) */
  insights?: InsightState;
  /** عدّاد تناوب تجربة توسيع الوقف — يزداد مع كل إشارة موسومة؛ محصّن من قصّ الذاكرة */
  stopExpSeq?: number;
  coins: Record<string, CoinMemory>;
}

/** بطاقة الارتباط بالنموذج: تُحفظ داخل memory.json نفسه وتُعرض في الواجهة والسجل المقروء */
export interface MemoryModelMeta {
  engine: string;
  factors: string;
  threshold: number;
  horizonBars: number;
  horizonInterval: string;
  cooldownMinutes: number;
  maxSignalsPerCoin: number;
  weightsBase: string;
  learning: string;
  dropClassifier: string;
  lossPostmortem: string;
  evGate?: string;
  insights?: string;
  stopExperiment?: string;
  valueZones?: string;
  validatedModel: string;
  validationDoc: string;
  dataSource: string;
}

export interface DropStats {
  oppTotal: number;
  oppOk: number;
  collTotal: number;
  collOk: number;
}

/** تشريح الخسارة: ماذا حدث فعلاً بعد خروجنا بالوقف؟ (8 شموع متابعة بعد الخروج) */
export type LossTag = 'recover' | 'plunge' | 'deteriorate' | 'chop';

export interface LossPostmortem {
  tag: LossTag;
  /** أقصى ارتداد في اتجاه الفكرة الأصلية بعد الخروج، نسبةً لسعر الخروج % */
  reboundPct: number;
  /** أعمق استمرار عكس الفكرة بعد الخروج، نسبةً لسعر الخروج % */
  furtherPct: number;
}

export interface LossPostStats {
  recover: number; // الفرصة كانت حقيقية — السعر ارتد فوق سعر الدخول
  plunge: number; // هبوط حاد — استمر نصف مسافة الوقف أبعد
  deteriorate: number; // تدهور — أغلق النافذة أخفض من الخروج بلا انهيار
  chop: number; // تشوش — لا استمرار ولا استعادة
  n: number; // الخسائر المشرّحة (اكتملت نافذتها)
}

const DATA_DIR = path.join(process.cwd(), 'data');
const FILE = path.join(DATA_DIR, 'memory.json');
const MAX_SIGNALS_PER_COIN = 300;
/** تكلفة التنفيذ ذهاباً وإياباً % — مطابقة لمحرك التداول الورقي (PAPER_FEES_PCT) */
export const FEE_PCT = 0.2;
const HORIZON = 8; // شموع متابعة النتيجة (8 × 15 دقيقة = ساعتان)
const MONITOR_INTERVAL = '15m';
const KLINE_LIMIT = 500;
const INTERVAL_MS_15 = 900_000; // 15 دقيقة
const COOLDOWN_MS = 3 * INTERVAL_MS_15; // تهدئة بين الإشارات (45 دقيقة)
const POST_EXIT_BARS = 8; // نافذة تشريح الخسارة بعد الخروج (8 × 15 دقيقة = ساعتان)

/**
 * تجربة توسيع الوقف — قياس حي في طبقة تسجيل الإشارات فقط (محرك التوصيات وبواباته لم تُمَس):
 *
 * الدافع المقيس من تشريح الخسائر: نحو 41% من الخسائر المشرَّحة كانت «فرصاً حقيقية» ارتدت
 * لسعر الدخول بعد خروج الوقف — وقف 1.5×ATR يستبق حركات صحيحة. طبقة الفهم اقترحت رسمياً
 * اختبار أ/ب حي: توسيع الوقف من 1.5×ATR إلى 1.75×ATR على شريحة حية وقياس الصافي قبل التعميم.
 *
 * التصميم:
 * - كل إشارة جديدة تُسجَّل بالتناوب الصارم عبر عدّاد stopExpSeq داخل memory.json نفسه:
 *   العدّاد يزداد قبل الوسم — فردي → S0، زوجي → S1. بلا عشوائية ولا انتقاء رجعي،
 *   والتناوب محصّن من قصّ الذاكرة (MAX_SIGNALS_PER_COIN) وإعادة تشغيل الدورات.
 * - S0 (أساس): الوقف كما هو 1.5×ATR حرفياً — لا تغيير إطلاقاً.
 * - S1 (تجربة): يُوسَّع الوقف فقط إلى 1.75×ATR عند التسجيل — الهدف والثقة والقرار كما هي.
 * - الحسم والتشريح يسيران تلقائياً على الوقف المُسجَّل لكل إشارة
 *   (evaluateSignalFromCandles وclassifyLossAfter يقرآن sig.stop المسجل).
 * - إشارات ما قبل التجربة وإشارات البناء الأولي بلا وسم — تُحتسب خارج المجموعتين.
 */
export const STOP_EXPERIMENT = true;
export const STOP_MULT_BASE = 1.5; // مضاعف الوقف الأساسي ×ATR — كما في المحرك حرفياً
export const STOP_MULT_WIDE = 1.75; // مضاعف الوقف الموسّع ×ATR — مجموعة التجربة S1
export type StopExpGroup = 'S0' | 'S1';

/** المجموعة التالية بالتناوب الصارم من عدّاد التسجيل: فردي → S0 (الأول)، زوجي → S1 */
export function nextStopExpGroup(seq: number): StopExpGroup {
  return seq % 2 === 1 ? 'S0' : 'S1';
}

/** الوقف الموسّع (S1): نفس اتجاه الوقف الأساسي بمضاعف أكبر — الهدف لم يُمَس */
export function widenedStop(action: 'BUY' | 'SELL', entry: number, baseStop: number): number {
  const dist = Math.abs(entry - baseStop);
  const sgn = action === 'BUY' ? -1 : 1; // شراء: الوقف تحت الدخول · بيع: فوقه
  return entry + sgn * dist * (STOP_MULT_WIDE / STOP_MULT_BASE);
}

/**
 * تجربة مناطق القيمة (VZP) — قياس شرائحي قرائي في طبقة التسجيل فقط (المحرك وبواباته لم تُمَس):
 *
 * الدافع: أدوات «مناطق القيمة» (Volume Profile / AVWAP / Order Flow) تحتل قمة الترتيبات
 * الشائعة للاستراتيجيات بزعم أن القرب من نقطة التحكم (POC — أثقل شريحة سعرية بحجم التداول)
 * يحسّن جودة الدخول. قياساتنا القائمة توحي بجودة خروج متواضعة (تحقق 0.6% من أفق 0.89%) —
 * فالفصل بين الرأي والدليل يمر باختبار شرائحي: هل إشارات القرب من POC تتفوق صافياً؟
 *
 * التصميم القرائي الصارم:
 * - كل إشارة تُوسم لحظة التسجيل ببعد |الدخول − POC| بوحدات ATR، وPOC يُحسب من ملف
 *   حجم-السعر لآخر VZP_LOOKBACK شمعة مغلقة حتى شمعة الإشارة فقط — لا تسريب مستقبلي.
 * - الفئات ثابتة للجميع: NEAR أقل من 0.5×ATR · MID بينهما · FAR عند 1.5×ATR وأبعد.
 * - الوسم قرائي خالص: لا يغيّر القرار ولا الثقة ولا الهدف ولا الوقف — الفئات تُقارن
 *   من النتائج المحسومة نفسها، وأي تفوق يصبح دليلاً لقرار محرك لاحق لا أكثر.
 * - إشارات خارج نافذة الملف (أقدم من الشموع المتاحة) تبقى بلا وسم وتُحتسب خارج الفئات.
 */
export const VZP_ENABLED = true;
export const VZP_LOOKBACK = 200; // شموع ملف حجم-السعر (200 × 15 دقيقة ≈ يومان)
export const VZP_PRICE_BUCKETS = 48; // دقة توزيع حجم-السعر
export const VZP_NEAR_ATR = 0.5; // حد فئة NEAR
export const VZP_FAR_ATR = 1.5; // حد فئة FAR (ما بينهما MID)
export type VzpBucket = 'NEAR' | 'MID' | 'FAR';

/** آخر قيمة منتهية في مصفوفة مؤشر — لتفادي قيم NaN الطرفية */
export function lastFiniteOf(arr: number[]): number {
  for (let i = arr.length - 1; i >= 0; i--) if (isFinite(arr[i])) return arr[i];
  return NaN;
}

/**
 * ملف حجم-السعر وPOC: حجم كل شمعة يُوزَّع بالتساوي على شرائح السعر التي يغطيها
 * (منخفضها → مرتفعها)، وPOC = مركز الشريحة الأثقل حجمًا. النطاق المعدوم (كل السعر
 * في نقطة) يعيد آخر إغلاق — لا قيمة مُختلقة.
 */
export function pocOf(candles: Candle[], priceBuckets = VZP_PRICE_BUCKETS): number | null {
  if (candles.length === 0 || priceBuckets <= 0) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (const c of candles) {
    if (c.l < lo) lo = c.l;
    if (c.h > hi) hi = c.h;
  }
  if (!(hi > lo)) return candles[candles.length - 1].c;
  const step = (hi - lo) / priceBuckets;
  const vol = new Array<number>(priceBuckets).fill(0);
  for (const c of candles) {
    const b0 = Math.max(0, Math.min(priceBuckets - 1, Math.floor((c.l - lo) / step)));
    const b1 = Math.max(0, Math.min(priceBuckets - 1, Math.floor((c.h - lo) / step)));
    if (b1 < b0) continue;
    const share = c.v / (b1 - b0 + 1);
    for (let b = b0; b <= b1; b++) vol[b] += share;
  }
  let best = 0;
  for (let b = 1; b < priceBuckets; b++) if (vol[b] > vol[best]) best = b;
  return lo + (best + 0.5) * step;
}

/** وسم مناطق القيمة: فئة القرب من POC والبعد الخام — null عند غياب ATR أو الشموع */
export function valueZoneTag(
  candles: Candle[],
  atrNow: number,
  entry: number,
  lookback = VZP_LOOKBACK
): { bucket: VzpBucket; distAtr: number } | null {
  if (!isFinite(atrNow) || atrNow <= 0 || candles.length === 0) return null;
  const win = candles.length > lookback ? candles.slice(candles.length - lookback) : candles;
  const poc = pocOf(win);
  if (poc === null) return null;
  const distAtr = Math.abs(entry - poc) / atrNow;
  const bucket: VzpBucket = distAtr < VZP_NEAR_ATR ? 'NEAR' : distAtr < VZP_FAR_ATR ? 'MID' : 'FAR';
  return { bucket, distAtr: r3(distAtr) };
}

/**
 * بوابة نظام 4 ساعات — افتراضياً معطلة (قياس فقط).
 * اختبار أ/ب على شموع حقيقية (scripts/eval-engine.ts) أظهر أن إشارات عكس
 * الاتجاه كانت رابحة في النافذة الأخيرة، فالقرار المنهجي: لا تُفعّل بوابة
 * لم تُقس أفضل — تُسجّل لقطة النظام مع كل إشارة دائماً لتتراكم الأدلة،
 * وتُفعّل الحجب الفعلي فقط عند ضبط REGIME_GATE=on وإذا أثبتت النافذة الأطول فائدة.
 */
export const REGIME_GATE_ENABLED = process.env.REGIME_GATE === 'on';

/**
 * بطاقة ارتباط الذاكرة بالنموذج — مشتقة من ثوابت المحرك نفسه لا من قيم منقولة يدوياً،
 * فأي تعديل مستقبلي على المحرك ينعكس هنا تلقائياً ويُحفظ داخل memory.json وMEMORY.md.
 */
const MODEL_META: MemoryModelMeta = {
  engine:
    'محرك التوصيات — ستة مؤشرات موزونة (decideAt)' +
    (REGIME_GATE_ENABLED
      ? ' + بوابة نظام 4 ساعات مفعّلة (REGIME_GATE=on)'
      : ' + بوابة نظام 4 ساعات قياس فقط — معطلة الحجب (REGIME_GATE=off)'),
  factors: 'RSI · MACD · EMA9/EMA21 · متوسط 50 · بولينجر · زخم 10 شموع',
  threshold: BUY_TH,
  horizonBars: HORIZON,
  horizonInterval: MONITOR_INTERVAL,
  cooldownMinutes: COOLDOWN_MS / 60_000,
  maxSignalsPerCoin: MAX_SIGNALS_PER_COIN,
  weightsBase:
    Object.entries(BASE_WEIGHTS)
      .map(([k, w]) => `${k} ${w}`)
      .join(' · ') +
    ` — مع أوزان متعلمة لكل عملة بحد أقصى ±${Math.round(MAX_DRIFT * 100)}% عن الأساس`,
  learning: `حلقة تدريب ذاتي: لا تعديل للأوزان قبل ${MIN_LEARN_SAMPLES} إشارة محسومة، والاعتماد يتطلب تفوقاً ${(ADOPT_MARGIN * 100).toFixed(0)} نقطة مئوية على الأساس`,
  dropClassifier:
    'مصنف سياق الهبوط (فرصة صحية / تصحيح / تشوش / انهيار) — دقته تُقاس من النتائج الفعلية عبر dropOk',
  lossPostmortem:
    'تشريح الخسارة بعد خروج الوقف (8 شموع متابعة): فرصة حقيقية ارتدت / هبوط حاد استمر / تدهور بطيء / تشوش — يتراكم لقياس ضيق الوقف وجودة الانخفاضات',
  evGate:
    'بوابة التوقع الصافي (meta-labeling) — قياس دائم: معايرة empirical-Bayes للثقة ومراقبة هل توقّع الإشارة يغطي رسوم 0.2% (حكم walk-forward بلا تسريب) — لا حجب تنفيذي منها حتى يثبت التقرير أن المسموح يتفوق صافياً',
  insights:
    'طبقة الفهم (lib/insight.ts) — كل دورة جمع تُشتق من الذاكرة الخام استنتاجات مقيسة: فجوة الرسوم عن التعادل، صدق نطاقات الثقة، جدوى كل عملة صافياً، ثمن الإشارات المعاكسة للنظام، بنية الخسائر، وإهدار الأهداف (MFE/MAE) — تُخزن في memory.json وتُعرض في MEMORY.md وAPI الذاكرة. مع كل إشارة جديدة تُسجل الثقة المعايرة (confAdj): احتمال النجاح المقيس من السجل المحسوم قبله (انكماش empirical-Bayes كما في البوابة)',
  stopExperiment:
    'تجربة توسيع الوقف (قياس حي — شرائح متناوبة): كل إشارة جديدة تُوسم S0 أساس (وقف 1.5×ATR كما هو) أو S1 تجربة (وقف موسّع 1.75×ATR والهدف كما هو) بالتناوب الصارم عبر عدّاد stopExpSeq داخل memory.json — التوسيع في طبقة التسجيل فقط: محرك التوصيات وبواباته لم تُمَس، والحسم والتشريح يسيران على الوقف المسجل لكل إشارة، ونتائج المجموعتين في جدول «تجربة توسيع الوقف» في MEMORY.md',
  valueZones:
    'تجربة مناطق القيمة VZP (قياس شرائحي قرائي): كل إشارة تُوسم لحظة تسجيلها ببعد الدخول عن POC (أثقل شريحة سعرية بحجم التداول في آخر 200 شمعة مغلقة حتى شمعة الإشارة) بوحدات ATR — NEAR أقل من 0.5 · MID بينهما · FAR عند 1.5 وأبعد — الوسم قرائي خالص لا يلمس المحرك ولا الوقف، ونتائج الفئات في جدول «تجربة مناطق القيمة» في MEMORY.md',
  validatedModel: STRATEGY_VALIDATION.model,
  validationDoc: 'docs/validation-2026-12.md',
  dataSource:
    'شموع 15 دقيقة مغلقة حقيقية — Binance أولاً ثم مرآته الرسمية (binance.vision) ثم Bybit عند انسداد خوادم التنفيذ: لا شموع افتراضية ولا محاكاة، وفشل كل المصادر يوقف التحديث برمأ صريح (BINANCE_UNAVAILABLE)',
};

let data: MemoryFile | undefined;
let bootstrapping: Promise<void> | null = null;
let lastSave = 0;
let saveQueued: Promise<void> | null = null;

/**
 * مزود نظام 4 ساعات — يضبطه مجمع الذاكرة قبل التهيئة (من نقاط تغيّر النموذج المدقق).
 * يعيد الحالة السارية على 4 ساعات عند اللحظة t، أو undefined إذا لا حكم متاح —
 * وعندها تعمل البوابة معطلة ولا يتغير سلوك المحرك إطلاقاً (تدهور رقيق بلا مخاطرة).
 */
type RegimeProvider = (symbol: string, t: number) => Regime4h | undefined;
let regimeProvider: RegimeProvider | null = null;

async function persist(force = false) {
  if (!data) return;
  const now = Date.now();
  if (!force && now - lastSave < 10_000) {
    if (!saveQueued) {
      saveQueued = new Promise((res) =>
        setTimeout(() => {
          saveQueued = null;
          void persist(true).then(res);
        }, 10_000)
      );
    }
    return;
  }
  lastSave = now;
  await fs.mkdir(DATA_DIR, { recursive: true });
  // بطاقة ارتباط النموذج تُختم في كل حفظ من ثوابت المحرك الحالية — فتظل توثيقاً
  // حياً ينعكس عليه أي تعديل مستقبلي تلقائياً، لا بطاقة قديمة متجمدة من أول إنشاء
  const out: MemoryFile = { ...data, model: MODEL_META };
  await fs.writeFile(FILE, JSON.stringify(out), 'utf8');
}

const r2 = (x: number) => Number(x.toFixed(2));
const r3 = (x: number) => Number(x.toFixed(3));

/** هل صدق تصنيف سياق الهبوط؟ (يُحسب لحظة حسم الإشارة) */
function dropOkOf(sig: MemSignal, favorable: boolean): boolean | undefined {
  const v = sig.ctx?.verdict;
  if (v !== 'opportunity' && v !== 'collapse') return undefined;
  const buys = sig.action === 'BUY';
  const collapse = v === 'collapse';
  // «فرصة» صحيحة: السعر ارتد صعوداً (للشراء) / فشل البيع. «انهيار» صحيح: استمر الهبوط
  return collapse ? (buys ? !favorable : favorable) : buys ? favorable : !favorable;
}

/**
 * تشريح الخسارة: ماذا حدث فعلاً بعد خروج الوقف؟
 * نافذة متابعة POST_EXIT_BARS شمعة مغلقة بعد الخروج — لا تشريح قبل اكتمالها
 * (نفس مبدأ horizonComplete: الحسم يتطلب إغلاق آخر شمعة في النافذة فعلاً).
 * التصنيف بترتيب الأولوية:
 * - recover: السعر عاد إلى مستوى الدخول — «الفرصة كانت حقيقية» والوقف استبقها
 * - plunge: السعر استمر نصف مسافة الوقف أبعد — «هبوطاً حاداً» والخروج أنقذنا من عمق أكبر
 * - deteriorate: آخر شمعة في النافذة أخفض من الخروج (للشراء) — «تدهور» بطيء بلا انهيار
 * - chop: لا استمرار ولا استعادة — «تشوش» حول مستوى الوقف
 * الأرقام (reboundPct/furtherPct) تُحفظ دائماً مع الوسم لتوثيق القصة كاملة،
 * والإحصاءات تتراكم لقياس: هل وقوفنا ضيق؟ هل الانخفاضات فرص أم فخاخ؟
 */
export function classifyLossAfter(sig: MemSignal, candles: Candle[]): LossPostmortem | undefined {
  if (sig.status !== 'loss' || !sig.exitTime || sig.exitPrice === undefined) return undefined;
  const winEnd = sig.exitTime + POST_EXIT_BARS * INTERVAL_MS_15;
  const newestCloseT = candles.length > 0 ? candles[candles.length - 1].t + INTERVAL_MS_15 : 0;
  // آخر شمعة في نافذة التشريح تفتح عند winEnd وتُغلق بعدها — كما في أفق الحسم
  if (newestCloseT < winEnd + INTERVAL_MS_15) return undefined;
  const buy = sig.action === 'BUY';
  const exit = sig.exitPrice;
  const stopDist = Math.abs(sig.entry - sig.stop);
  const plungeLevel = buy ? sig.stop - stopDist / 2 : sig.stop + stopDist / 2;
  let rebound = 0;
  let further = 0;
  let touchedEntry = false;
  let plunged = false;
  let lastClose: number | null = null;
  for (const cd of candles) {
    if (cd.t <= sig.exitTime) continue;
    if (cd.t > winEnd) break;
    const rec = buy ? ((cd.h - exit) / exit) * 100 : ((exit - cd.l) / exit) * 100;
    const fur = buy ? ((exit - cd.l) / exit) * 100 : ((cd.h - exit) / exit) * 100;
    if (rec > rebound) rebound = rec;
    if (fur > further) further = fur;
    if (buy ? cd.h >= sig.entry : cd.l <= sig.entry) touchedEntry = true;
    if (stopDist > 0 && (buy ? cd.l <= plungeLevel : cd.h >= plungeLevel)) plunged = true;
    lastClose = cd.c;
  }
  if (lastClose === null) return undefined;
  let tag: LossTag;
  if (touchedEntry) tag = 'recover';
  else if (plunged) tag = 'plunge';
  else if (buy ? lastClose < exit : lastClose > exit) tag = 'deteriorate';
  else tag = 'chop';
  return { tag, reboundPct: r2(rebound), furtherPct: r2(further) };
}

/** إلحاق التشريح عند اكتمال النافذة — يُنفّذ مرة واحدة ثم يثبت في السجل */
function attachLossPostmortem(sig: MemSignal, candles: Candle[]): MemSignal {
  if (sig.status !== 'loss' || sig.afterLoss) return sig;
  const pm = classifyLossAfter(sig, candles);
  return pm ? { ...sig, afterLoss: pm } : sig;
}

export function evaluateSignalFromCandles(sig: MemSignal, candles: Candle[]): MemSignal {
  if (sig.status !== 'open') return sig;
  const horizonEnd = sig.time + HORIZON * INTERVAL_MS_15;
  const dir = sig.action === 'BUY' ? 1 : -1;
  let mfe = 0;
  let mae = 0;
  // ابحث عن الشموع التالية للإشارة ضمن أفق المتابعة
  for (let j = 0; j < candles.length; j++) {
    const cd = candles[j];
    if (cd.t <= sig.time) continue;
    if (cd.t > horizonEnd) break;
    const fav = sig.action === 'BUY' ? ((cd.h - sig.entry) / sig.entry) * 100 : ((sig.entry - cd.l) / sig.entry) * 100;
    const adv = sig.action === 'BUY' ? ((sig.entry - cd.l) / sig.entry) * 100 : ((cd.h - sig.entry) / sig.entry) * 100;
    if (fav > mfe) mfe = fav;
    if (adv > mae) mae = adv;
    if (sig.action === 'BUY') {
      // القاعدة المتشائمة الموحّدة (مطابقة لبروتوكول التحقق docs/validation-2026-12.md):
      // الوقف يُفحص أولاً — فإذا لمست الشمعة الهدف والوقف معاً تُسجَّل خسارة،
      // لأن التسلسل الداخلي للسعر داخل الشمعة غير معروف ولا يُفترض التسلسل المفيد.
      if (cd.l <= sig.stop) {
        const pnl = ((sig.stop - sig.entry) / sig.entry) * 100 * dir;
        return {
          ...sig,
          status: 'loss',
          exitTime: cd.t,
          exitPrice: sig.stop,
          pnlPct: r3(pnl),
          mfe: r2(mfe),
          mae: r2(mae),
          dropOk: dropOkOf(sig, false),
        };
      }
      if (cd.h >= sig.target) {
        const pnl = ((sig.target - sig.entry) / sig.entry) * 100 * dir;
        return {
          ...sig,
          status: 'win',
          exitTime: cd.t,
          exitPrice: sig.target,
          pnlPct: r3(pnl),
          mfe: r2(mfe),
          mae: r2(mae),
          dropOk: dropOkOf(sig, true),
        };
      }
    } else {
      if (cd.h >= sig.stop) {
        const pnl = ((sig.stop - sig.entry) / sig.entry) * 100 * dir;
        return {
          ...sig,
          status: 'loss',
          exitTime: cd.t,
          exitPrice: sig.stop,
          pnlPct: r3(pnl),
          mfe: r2(mfe),
          mae: r2(mae),
          dropOk: dropOkOf(sig, false),
        };
      }
      if (cd.l <= sig.target) {
        const pnl = ((sig.target - sig.entry) / sig.entry) * 100 * dir;
        return {
          ...sig,
          status: 'win',
          exitTime: cd.t,
          exitPrice: sig.target,
          pnlPct: r3(pnl),
          mfe: r2(mfe),
          mae: r2(mae),
          dropOk: dropOkOf(sig, true),
        };
      }
    }
  }
  // انتهى أفق المتابعة دون لمس الهدف أو الوقف -> خروج عند إغلاق شمعة الأفق الثامنة.
  // الحسم يتطلب أن يكون إغلاق آخر شمعة داخل الأفق قد وقع فعلاً (شمعة الثامنة متاحة) —
  // أفق جزئي (كالذي تراه الحلقة الحية بعد 2-3 شموع مثلاً) لا يُحسم مبكراً وإلا بقيت مفتوحة
  // حتى لمس حاجز أو اكتمال الأفق — وإلا لاختلفت نتيجة الحية عن إعادة البناء التاريخية.
  let exitCandle: Candle | null = null;
  for (const cd of candles) {
    if (cd.t > sig.time && cd.t <= horizonEnd) exitCandle = cd;
  }
  const newestCloseT = candles.length > 0 ? candles[candles.length - 1].t + INTERVAL_MS_15 : 0;
  // آخر شمعة في الأفق تفتح عند horizonEnd وتُغلق بعد شمعة كاملة — لا تُحسم قبل إغلاقها
  // (كان الشرط newestCloseT >= horizonEnd فيحسم الحي بعد 7 شموع بينما إعادة البناء تحسم بعد 8)
  const horizonComplete = newestCloseT >= horizonEnd + INTERVAL_MS_15;
  if (exitCandle && horizonComplete) {
    const pnl = ((exitCandle.c - sig.entry) / sig.entry) * 100 * dir;
    const status: SignalStatus = pnl >= 0.4 ? 'win' : pnl <= -0.4 ? 'loss' : 'neutral';
    return {
      ...sig,
      status,
      exitTime: exitCandle.t,
      exitPrice: exitCandle.c,
      pnlPct: r3(pnl),
      mfe: r2(mfe),
      mae: r2(mae),
      dropOk: dropOkOf(sig, mfe >= mae),
    };
  }
  // أفق المتابعة لم يكتمل بعد -> تبقى مفتوحة
  return sig;
}

/** معامل الربح والتوقع بعد خصم الرسوم من كل صفقة محسومة (دالة نقية قابلة للاختبار) */
export function netPnlStats(
  pnls: number[],
  feePct: number = FEE_PCT
): { profitFactorNet: number | null; expectancyNet: number | null } {
  if (pnls.length === 0) return { profitFactorNet: null, expectancyNet: null };
  const nets = pnls.map((x) => x - feePct);
  const gw = nets.filter((x) => x > 0).reduce((a, x) => a + x, 0);
  const gl = nets.filter((x) => x < 0).reduce((a, x) => a - x, 0);
  return {
    profitFactorNet: gl > 0 ? r2(gw / gl) : null,
    expectancyNet: r3(nets.reduce((a, x) => a + x, 0) / nets.length),
  };
}

/** إحصاءات مجموعة واحدة من تجربة توسيع الوقف (دالة نقية قابلة للاختبار) */
export interface StopExpGroupStat {
  group: StopExpGroup;
  stopMult: number;
  recorded: number;
  decided: number;
  wins: number;
  losses: number;
  accuracy: number | null;
  avgNetPct: number | null;
  netSumPct: number;
  pfNet: number | null;
  avgLossDepthPct: number | null;
  recoverN: number;
  recoverSharePct: number | null;
}

export function stopExpGroupStat(
  group: StopExpGroup,
  signals: MemSignal[]
): StopExpGroupStat | null {
  const arr = signals.filter((s) => s.stopExp === group);
  if (arr.length === 0) return null;
  const withPnl = arr.filter((s) => s.status !== 'open' && s.pnlPct !== undefined);
  const wins = arr.filter((s) => s.status === 'win').length;
  const losses = arr.filter((s) => s.status === 'loss').length;
  const decided = wins + losses;
  const nets = withPnl.map((s) => (s.pnlPct ?? 0) - FEE_PCT);
  const gw = nets.filter((x) => x > 0).reduce((a, x) => a + x, 0);
  const gl = nets.filter((x) => x < 0).reduce((a, x) => a - x, 0);
  const lossArr = arr.filter((s) => s.status === 'loss');
  const depths = lossArr.map((s) => Math.abs(s.pnlPct ?? 0));
  const postmortemed = lossArr.filter((s) => s.afterLoss);
  const recoverN = postmortemed.filter((s) => s.afterLoss!.tag === 'recover').length;
  return {
    group,
    stopMult: group === 'S1' ? STOP_MULT_WIDE : STOP_MULT_BASE,
    recorded: arr.length,
    decided,
    wins,
    losses,
    accuracy: decided > 0 ? wins / decided : null,
    avgNetPct: nets.length > 0 ? r3(nets.reduce((a, x) => a + x, 0) / nets.length) : null,
    netSumPct: r2(nets.reduce((a, x) => a + x, 0)),
    pfNet: gl > 0 ? r2(gw / gl) : null,
    avgLossDepthPct: depths.length > 0 ? r2(depths.reduce((a, x) => a + x, 0) / depths.length) : null,
    recoverN,
    recoverSharePct: postmortemed.length > 0 ? (recoverN / postmortemed.length) * 100 : null,
  };
}

/** إحصاءات فئة واحدة من تجربة مناطق القيمة (دالة نقية قابلة للاختبار) */
export interface VzpBucketStat {
  bucket: VzpBucket;
  recorded: number;
  decided: number;
  wins: number;
  losses: number;
  accuracy: number | null;
  avgNetPct: number | null;
  netSumPct: number;
  pfNet: number | null;
}

export function vzpBucketStat(bucket: VzpBucket, signals: MemSignal[]): VzpBucketStat | null {
  const arr = signals.filter((s) => s.vzpBucket === bucket);
  if (arr.length === 0) return null;
  const withPnl = arr.filter((s) => s.status !== 'open' && s.pnlPct !== undefined);
  const wins = arr.filter((s) => s.status === 'win').length;
  const losses = arr.filter((s) => s.status === 'loss').length;
  const decided = wins + losses;
  const nets = withPnl.map((s) => (s.pnlPct ?? 0) - FEE_PCT);
  const gw = nets.filter((x) => x > 0).reduce((a, x) => a + x, 0);
  const gl = nets.filter((x) => x < 0).reduce((a, x) => a - x, 0);
  return {
    bucket,
    recorded: arr.length,
    decided,
    wins,
    losses,
    accuracy: decided > 0 ? wins / decided : null,
    avgNetPct: nets.length > 0 ? r3(nets.reduce((a, x) => a + x, 0) / nets.length) : null,
    netSumPct: r2(nets.reduce((a, x) => a + x, 0)),
    pfNet: gl > 0 ? r2(gw / gl) : null,
  };
}

/** كل إشارات السجل عبر العملات — لعينة تجربة توسيع الوقف */
function allSignalsFlat(): MemSignal[] {
  const out: MemSignal[] = [];
  for (const cm of Object.values(data!.coins)) out.push(...cm.signals);
  return out;
}

interface CoinStats {
  total: number;
  open: number;
  wins: number;
  losses: number;
  neutral: number;
  decided: number;
  accuracy: number | null;
  trust: number;
  profitFactor: number | null;
  expectancy: number | null;
  /** بعد خصم الرسوم FEE_PCT — الرقمان اللذان يهمّان فعلاً */
  profitFactorNet: number | null;
  expectancyNet: number | null;
  drop: DropStats;
  /** تشريح الخسائر المحسومة: فرصة / هبوط حاد / تدهور / تشوش */
  lossPost: LossPostStats;
  calib: CalibBucket[];
  regime: { aligned: RegimeGroupAcc; counter: RegimeGroupAcc; none: RegimeGroupAcc };
}

function statsOfCoin(mem: CoinMemory): CoinStats {
  const total = mem.signals.length;
  const open = mem.signals.filter((s) => s.status === 'open').length;
  const wins = mem.signals.filter((s) => s.status === 'win').length;
  const losses = mem.signals.filter((s) => s.status === 'loss').length;
  const neutral = mem.signals.filter((s) => s.status === 'neutral').length;
  const decided = wins + losses;
  const accuracy = decided > 0 ? wins / decided : null;
  const trust = decided >= 5 && accuracy !== null ? Math.min(1.4, Math.max(0.6, 0.6 + accuracy * 0.8)) : 1.0;
  const withPnl = mem.signals.filter((s) => s.status !== 'open' && s.pnlPct !== undefined);
  const sumWin = withPnl.filter((s) => s.status === 'win').reduce((a, s) => a + (s.pnlPct ?? 0), 0);
  const sumLoss = withPnl.filter((s) => s.status === 'loss').reduce((a, s) => a + Math.abs(s.pnlPct ?? 0), 0);
  const profitFactor = sumLoss > 0 ? r2(sumWin / sumLoss) : null;
  const expectancy = withPnl.length > 0 ? r3(withPnl.reduce((a, s) => a + (s.pnlPct ?? 0), 0) / withPnl.length) : null;
  const { profitFactorNet, expectancyNet } = netPnlStats(withPnl.map((s) => s.pnlPct ?? 0));
  const opp = mem.signals.filter((s) => s.ctx?.verdict === 'opportunity' && s.dropOk !== undefined && s.status !== 'open');
  const coll = mem.signals.filter((s) => s.ctx?.verdict === 'collapse' && s.dropOk !== undefined && s.status !== 'open');
  const drop: DropStats = {
    oppTotal: opp.length,
    oppOk: opp.filter((s) => s.dropOk === true).length,
    collTotal: coll.length,
    collOk: coll.filter((s) => s.dropOk === true).length,
  };
  const lossTagged = mem.signals.filter((s) => s.status === 'loss' && s.afterLoss);
  const lossPost: LossPostStats = {
    recover: lossTagged.filter((s) => s.afterLoss!.tag === 'recover').length,
    plunge: lossTagged.filter((s) => s.afterLoss!.tag === 'plunge').length,
    deteriorate: lossTagged.filter((s) => s.afterLoss!.tag === 'deteriorate').length,
    chop: lossTagged.filter((s) => s.afterLoss!.tag === 'chop').length,
    n: lossTagged.length,
  };
  return {
    total,
    open,
    wins,
    losses,
    neutral,
    decided,
    accuracy,
    trust,
    profitFactor,
    expectancy,
    profitFactorNet,
    expectancyNet,
    drop,
    lossPost,
    calib: calibrationOf(mem.signals),
    regime: regimeAccOf(mem.signals),
  };
}

/** لقطة درجات المؤشرات لحظة القرار (مادة التدريب الذاتي) */
function factorsSnap(dec: Decision): FactorSnap {
  const sc = (k: string) => dec.factors.find((f) => f.key === k)?.score ?? 0;
  return { rsi: r2(sc('rsi')), macd: r2(sc('macd')), ema: r2(sc('ema')), trend: r2(sc('trend')), bb: r2(sc('bb')), roc: r2(sc('roc')) };
}

/** لقطة سياق الهبوط لحظة القرار */
function ctxSnap(dec: Decision): SignalCtx | undefined {
  if (!dec.ctx || dec.ctx.verdict === 'none') return undefined;
  return {
    verdict: dec.ctx.verdict,
    score: r2(dec.ctx.score),
    dropAtr: r2(dec.ctx.features.dropAtr),
    dropPct: r2(dec.ctx.features.dropPct),
    volumeRatio: r2(dec.ctx.features.volumeRatio),
  };
}

/** تغير بيتكوين % عند وقت معين (عدوى السوق لمصنف الهبوط) */
function btcDropAt(map: Map<number, number> | undefined, t: number): number | undefined {
  if (!map) return undefined;
  const now = map.get(t);
  const prev = map.get(t - 6 * INTERVAL_MS_15);
  if (now === undefined || prev === undefined || prev === 0) return undefined;
  return ((now - prev) / prev) * 100;
}

/**
 * كل الإشارات المحسومة عبر كل العملات — عينة معايرة بوابة التوقع الصافي.
 * تُستدعى بعد تهيئة الذاكرة فقط: لحظة تسجيل إشارة جديدة (العارض السابق طبيعياً)
 * وفي التقييم التاريخي الشامل (walk-forward بترتيب لحظات الحسم).
 */
function allResolvedSamples(): GateSample[] {
  const out: GateSample[] = [];
  for (const cm of Object.values(data!.coins)) {
    for (const s of cm.signals) {
      if ((s.status === 'win' || s.status === 'loss') && s.pnlPct !== undefined && s.exitTime !== undefined) {
        out.push({ conf: s.conf, pnlPct: s.pnlPct, exitTime: s.exitTime });
      }
    }
  }
  return out;
}

export class MemoryStore {
  /** ضبط مزود نظام 4 ساعات قبل التهيئة (استدعاء واحد من مجمع الذاكرة) */
  static setRegimeProvider(p: RegimeProvider | null) {
    regimeProvider = p;
  }

  /** تحميل الذاكرة، وإنشاءها أول مرة عبر مسح تاريخ 500 شمعة لكل عملة */
  static async ready(): Promise<MemoryFile> {
    if (!data) {
      if (!bootstrapping) {
        bootstrapping = (async () => {
          await fs.mkdir(DATA_DIR, { recursive: true });
          let loaded = false;
          try {
            const raw = await fs.readFile(FILE, 'utf8');
            const parsed = JSON.parse(raw) as MemoryFile;
            if (parsed && parsed.version === 1 && parsed.coins) {
              data = { ...parsed, model: parsed.model ?? MODEL_META };
              loaded = true;
            }
          } catch {
            loaded = false;
          }
          if (!loaded) {
            data = { version: 1, updatedAt: Date.now(), coins: {}, model: MODEL_META };
            await this.backfillAll();
            await persist(true);
          }
        })();
      }
      await bootstrapping;
      bootstrapping = null;
    }
    const d: MemoryFile | undefined = data;
    if (!d) throw new Error('فشل تهيئة الذاكرة المتراكمة');
    return d;
  }

  /** إعادة بناء الذاكرة من التاريخ (تشغيل أولي أو تصفير) */
  static async backfillAll() {
    if (!data) data = { version: 1, updatedAt: Date.now(), coins: {}, model: MODEL_META };
    // شموع بيتكوين كمرجع لعدوى السوق في مصنف الهبوط (قيم حقيقية فقط)
    let btcMap: Map<number, number> | undefined;
    try {
      const btc = await getKlines('BTCUSDT', MONITOR_INTERVAL, KLINE_LIMIT);
      btcMap = new Map(btc.map((c) => [c.t, c.c]));
    } catch {
      btcMap = undefined;
    }
    for (const coin of COINS) {
      try {
        const candles = await getKlines(coin.symbol, MONITOR_INTERVAL, KLINE_LIMIT);
        this.backfillCoin(coin.symbol, candles, coin.symbol === 'BTCUSDT' ? undefined : btcMap);
      } catch {
        // عملة بلا اتصال تُتجاوز — لا بديل افتراضي، الذاكرة لا تلمس إلا قيماً حقيقية
      }
    }
    data.updatedAt = Date.now();
  }

  private static backfillCoin(symbol: string, candles: Candle[], btcMap?: Map<number, number>) {
    const mem: CoinMemory = { lastAction: 'WAIT', signals: [] };
    const ind = computeAll(candles);
    let lastAction: Verdict = 'WAIT';
    let lastSigTime = 0;
    for (let i = 80; i < candles.length; i++) {
      const btcDropPct = btcDropAt(btcMap, candles[i].t);
      const regime4h = regimeProvider ? (regimeProvider(symbol, candles[i].t) ?? null) : null;
      const dec = decideAt(ind, i, BUY_TH, {
        btcDropPct,
        regime4h: REGIME_GATE_ENABLED ? regime4h : null,
      });
      if (
        dec.action !== 'WAIT' &&
        dec.action !== lastAction &&
        dec.levels &&
        candles[i].t - lastSigTime >= COOLDOWN_MS
      ) {
        // وسم مناطق القيمة في إعادة البناء التاريخي: نافذة مقطوعة حتى شمعة الإشارة i فقط
        // (لا تسريب مستقبلي) وATR عند نفس الشمعة — مطابق تماماً لما سيسجل حياً
        const vzpBf = VZP_ENABLED
          ? valueZoneTag(candles.slice(0, i + 1), ind.atr14[i], dec.levels.entry)
          : null;
        const sig: MemSignal = {
          id: `${symbol}-${candles[i].t}`,
          symbol,
          action: dec.action,
          time: candles[i].t,
          entry: dec.levels.entry,
          target: dec.levels.target,
          stop: dec.levels.stop,
          conf: dec.confidence,
          status: 'open',
          reason: dec.reasons.find((r) => !r.startsWith('تقلب')) ?? '',
          factors: factorsSnap(dec),
          ctx: ctxSnap(dec),
          ...(regime4h ? { regime4h } : {}), // لقطة النظام تُسجل دائماً — القياس مستقل عن الحجب
          ...(vzpBf ? { vzpBucket: vzpBf.bucket, vzpDistAtr: vzpBf.distAtr } : {}),
        };
        const resolved = evaluateSignalFromCandles(sig, candles);
        mem.signals.push(attachLossPostmortem(resolved, candles));
        lastSigTime = candles[i].t;
      }
      lastAction = dec.action;
    }
    mem.lastAction = lastAction;
    if (mem.signals.length > MAX_SIGNALS_PER_COIN) {
      mem.signals = mem.signals.slice(-MAX_SIGNALS_PER_COIN);
    }
    data!.coins[symbol] = mem;
  }

  /**
   * تحديث لحظي: تقييم الإشارات المفتوحة + تسجيل إشارة جديدة عند تغيّر الحالة
   */
  static async updateCoin(
    symbol: string,
    candles: Candle[],
    ind: Indicators,
    dec: Decision,
    regime4h?: Regime4h | null,
    provider?: string
  ): Promise<{ lastAction: string; stats: CoinStats }> {
    const mem = await this.coinMem(symbol);
    // ختم المصدر: يجعل قدم بيانات كل عملة معروفة صراحة (شفافية المصدر)
    mem.sync = {
      at: Date.now(),
      provider: provider ?? lastSourceOf(symbol, MONITOR_INTERVAL) ?? 'unknown',
    };
    // 1) تقييم الإشارات المفتوحة بالسعر الحالي
    mem.signals = mem.signals.map((s) => attachLossPostmortem(evaluateSignalFromCandles(s, candles), candles));
    // 1-ب) ترحيل وسم مناطق القيمة (VZP): أي إشارة مخزنة بلا وسم ما زال موقعها داخل نافذة
    // الشموع الحالية يُوسم بنفس الحساب الذي كان سيُطبق لحظة تسجيلها — نافذة مقطوعة حتى
    // شمعة الإشارة فقط (لا تسريب مستقبلي) وATR عند شمعة الإشارة نفسها. الترحيل لا يكرر
    // نفسه (idempotent): الموسوم يُتخطى، والإشارات خارج النافذة تبقى بلا وسم بلا تدخل.
    if (VZP_ENABLED) {
      const tIdx = new Map<number, number>();
      for (let ci = 0; ci < candles.length; ci++) tIdx.set(candles[ci].t, ci);
      for (let si = 0; si < mem.signals.length; si++) {
        const s = mem.signals[si];
        if (s.vzpBucket) continue;
        const ci = tIdx.get(s.time);
        if (ci === undefined) continue;
        const atrNow = ci < ind.atr14.length ? ind.atr14[ci] : NaN;
        const tag = valueZoneTag(candles.slice(0, ci + 1), atrNow, s.entry);
        if (tag) mem.signals[si] = { ...s, vzpBucket: tag.bucket, vzpDistAtr: tag.distAtr };
      }
    }
    // 2) تسجيل إشارة جديدة إذا تغيّرت حالة النموذج (مع فترة تهدئة)
    const lastSig = mem.signals[mem.signals.length - 1];
    const lastSigTime = lastSig ? lastSig.time : 0;
    if (
      dec.action !== 'WAIT' &&
      dec.action !== (mem.lastAction as Verdict) &&
      dec.levels &&
      Date.now() - lastSigTime >= COOLDOWN_MS
    ) {
      const lastCandle = candles[candles.length - 1];
      // بوابة التوقع الصافي: الحكم لحظة التسجيل من معايرة السجل المحسوم قبله فقط —
      // الإشارة تُسجل دائماً مع حكمها (مسموح/محجوب/بلا عينة) للقياس المضاد الدائم
      // عارض سابق واحد يخدم البوابة والثقة المعايرة معاً — المحسوم قبل هذه الإشارة فقط
      const priorSamples = allResolvedSamples();
      const gateEst = calibrateEv(priorSamples, dec.confidence, FEE_PCT);
      // الثقة المعايرة (طبقة الفهم): الاحتمال المقيس من السجل قبله — null قبل اكتمال العينة
      // فلا يُخترع رقم بلا دليل، ويتراكم دليل «هل المعايرة نفسها تصدق؟» مع كل إشارة
      const confAdj = measuredConfidence(priorSamples, dec.confidence, FEE_PCT);
      // تجربة توسيع الوقف (قياس حي — طبقة التسجيل فقط، لا تلمس المحرك ولا بواباته):
      // تناوب صارم عبر عدّاد stopExpSeq داخل memory.json — محصّن من قصّ الذاكرة
      // وإعادة تشغيل الدورات. إعادة تسجيل إشارة بنفس المعرف تحفظ مجموعتها الأصلية
      // بلا تقدّم العدّاد، فلا انحياز في التوزيع.
      const dupId = `${symbol}-${lastCandle.t}`;
      const dupPrior = mem.signals.find((s) => s.id === dupId && s.stopExp);
      const stopExpSeq = dupPrior ? (data!.stopExpSeq ?? 0) : (data!.stopExpSeq ?? 0) + 1;
      const stopGroup: StopExpGroup = dupPrior?.stopExp ?? nextStopExpGroup(stopExpSeq);
      // وسم مناطق القيمة لحظة التسجيل: POC من نافذة الشموع حتى آخر شمعة مغلقة (شمعة الإشارة)،
      // وATR من مؤشرات نفس الشموع — قرائي خالص لا يلمس القرار ولا الهدف ولا الوقف
      const vzpNew = VZP_ENABLED ? valueZoneTag(candles, lastFiniteOf(ind.atr14), dec.levels.entry) : null;
      const sig: MemSignal = {
        id: `${symbol}-${lastCandle.t}`,
        symbol,
        action: dec.action,
        time: lastCandle.t,
        entry: dec.levels.entry,
        target: dec.levels.target,
        // وقف التجربة: S1 فقط يتوسع إلى 1.75×ATR — S0 والأساس كما هي حرفياً
        stop:
          STOP_EXPERIMENT && stopGroup === 'S1'
            ? widenedStop(dec.action, dec.levels.entry, dec.levels.stop)
            : dec.levels.stop,
        conf: dec.confidence,
        status: 'open',
        reason: dec.reasons.find((r) => !r.startsWith('تقلب')) ?? '',
        factors: factorsSnap(dec),
        ctx: ctxSnap(dec),
        // لقطة النظام: من المزود صراحة أو من القرار — تُسجل دائماً حتى مع الحجب معطل
        ...((regime4h ?? dec.regime) ? { regime4h: (regime4h ?? dec.regime)! } : {}),
        ev: r3(gateEst.ev),
        gate: gateEst.verdict,
        ...(confAdj !== null ? { confAdj } : {}),
        // وسم التجربة يُسجل دائماً مع الإشارة — نتائج المجموعتين تتراكم للقياس المضاد
        ...(STOP_EXPERIMENT ? { stopExp: stopGroup } : {}),
        // وسم مناطق القيمة: فئة البعد عن POC — يتراكم لقياس هل القرب من القيمة يحسن الصافي
        ...(vzpNew ? { vzpBucket: vzpNew.bucket, vzpDistAtr: vzpNew.distAtr } : {}),
      };
      data!.stopExpSeq = stopExpSeq;
      // إزالة إشارة قديمة بنفس الطابع الزمني (تفادي التكرار)
      mem.signals = mem.signals.filter((s) => s.id !== sig.id);
      mem.signals.push(sig);
      if (mem.signals.length > MAX_SIGNALS_PER_COIN) {
        mem.signals = mem.signals.slice(-MAX_SIGNALS_PER_COIN);
      }
    }
    mem.lastAction = dec.action;
    data!.coins[symbol] = mem;
    data!.updatedAt = Date.now();
    await persist();
    return { lastAction: mem.lastAction, stats: statsOfCoin(mem) };
  }

  /** حفظ فوري مخصص للمهام القصيرة التي تنتهي بعد تحديث عدة عملات. */
  static async flush(): Promise<void> {
    await this.ready();
    await persist(true);
  }

  static async coinMem(symbol: string): Promise<CoinMemory> {
    await this.ready();
    if (!data!.coins[symbol]) {
      data!.coins[symbol] = { lastAction: 'WAIT', signals: [] };
    }
    return data!.coins[symbol];
  }

  static async statsFor(symbol: string) {
    const mem = await this.coinMem(symbol);
    return statsOfCoin(mem);
  }

  /** كل إشارات العملة (لحلقة التدريب الذاتي) */
  static async rawSignals(symbol: string): Promise<MemSignal[]> {
    const mem = await this.coinMem(symbol);
    return [...mem.signals];
  }

  static async recentSignals(symbol: string, count = 12) {
    const mem = await this.coinMem(symbol);
    return [...mem.signals].slice(-count).reverse();
  }

  static async globalStats() {
    await this.ready();
    let wins = 0;
    let losses = 0;
    let neutral = 0;
    let open = 0;
    let total = 0;
    let sumWin = 0;
    let sumLoss = 0;
    let pnlSum = 0;
    let pnlN = 0;
    const allPnls: number[] = [];
    const drop: DropStats = { oppTotal: 0, oppOk: 0, collTotal: 0, collOk: 0 };
    const lossPost: LossPostStats = { recover: 0, plunge: 0, deteriorate: 0, chop: 0, n: 0 };
    const perCoin: Array<{ symbol: string; stats: CoinStats }> = [];
    // تجميع معايرة الثقة ودقة التوافق مع نظام 4 ساعات عبر كل العملات
    const calibN = CALIB_BUCKETS.map(() => 0);
    const calibW = CALIB_BUCKETS.map(() => 0);
    const calibAdjN = CALIB_BUCKETS.map(() => 0);
    const calibAdjW = CALIB_BUCKETS.map(() => 0);
    const reg = { aligned: { n: 0, w: 0 }, counter: { n: 0, w: 0 }, none: { n: 0, w: 0 } };
    const bucketIdxOf = (conf: number) => {
      for (let i = 0; i < CALIB_BUCKETS.length; i++) {
        if (conf >= CALIB_BUCKETS[i].lo && conf < CALIB_BUCKETS[i].hi) return i;
      }
      return -1;
    };
    for (const coin of COINS) {
      const mem = data!.coins[coin.symbol];
      if (!mem) continue;
      const st = statsOfCoin(mem);
      wins += st.wins;
      losses += st.losses;
      neutral += st.neutral;
      open += st.open;
      total += st.total;
      for (const s of mem.signals) {
        if (s.status === 'open' || s.pnlPct === undefined) continue;
        pnlSum += s.pnlPct;
        pnlN++;
        allPnls.push(s.pnlPct);
        if (s.status === 'win') sumWin += s.pnlPct;
        if (s.status === 'loss') sumLoss += Math.abs(s.pnlPct);
        // معايرة الثقة: المحسومة فقط (win/loss)
        if (s.status === 'win' || s.status === 'loss') {
          const bi = bucketIdxOf(s.conf);
          if (bi >= 0) {
            calibN[bi]++;
            if (s.status === 'win') calibW[bi]++;
          }
          // معايرة المعايرة: دقة confAdj نفسها — دليل جاهزية الثقة المعايرة كمدخل قرار
          if (s.confAdj !== undefined) {
            const aj = bucketIdxOf(s.confAdj);
            if (aj >= 0) {
              calibAdjN[aj]++;
              if (s.status === 'win') calibAdjW[aj]++;
            }
          }
          const r = s.regime4h;
          const g = !r || r === 'FLAT'
            ? reg.none
            : (s.action === 'BUY' && r === 'LONG') || (s.action === 'SELL' && r === 'SHORT')
              ? reg.aligned
              : reg.counter;
          g.n++;
          if (s.status === 'win') g.w++;
        }
      }
      drop.oppTotal += st.drop.oppTotal;
      drop.oppOk += st.drop.oppOk;
      drop.collTotal += st.drop.collTotal;
      drop.collOk += st.drop.collOk;
      lossPost.recover += st.lossPost.recover;
      lossPost.plunge += st.lossPost.plunge;
      lossPost.deteriorate += st.lossPost.deteriorate;
      lossPost.chop += st.lossPost.chop;
      lossPost.n += st.lossPost.n;
      perCoin.push({ symbol: coin.symbol, stats: st });
    }
    // تقييم البوابة تاريخياً على السجل الكامل — walk-forward بلا تسريب مستقبلي
    const gate = walkForwardGate(allResolvedSamples(), FEE_PCT);
    const decided = wins + losses;
    const accuracy = decided > 0 ? wins / decided : null;
    const profitFactor = sumLoss > 0 ? r2(sumWin / sumLoss) : null;
    const expectancy = pnlN > 0 ? r3(pnlSum / pnlN) : null;
    const { profitFactorNet, expectancyNet } = netPnlStats(allPnls);
    const calib: CalibBucket[] = CALIB_BUCKETS.map((b, i) => ({
      label: b.label,
      n: calibN[i],
      acc: calibN[i] >= 3 ? calibW[i] / calibN[i] : null,
    }));
    const calibAdj: CalibBucket[] = CALIB_BUCKETS.map((b, i) => ({
      label: b.label,
      n: calibAdjN[i],
      acc: calibAdjN[i] >= 3 ? calibAdjW[i] / calibAdjN[i] : null,
    }));
    const regimeAgg = {
      aligned: { n: reg.aligned.n, acc: reg.aligned.n >= 3 ? reg.aligned.w / reg.aligned.n : null },
      counter: { n: reg.counter.n, acc: reg.counter.n >= 3 ? reg.counter.w / reg.counter.n : null },
      none: { n: reg.none.n, acc: reg.none.n >= 3 ? reg.none.w / reg.none.n : null },
    };
    // تجربة توسيع الوقف: إحصاءات المجموعتين من إشارات السجل كلها — تُعرض في MEMORY.md
    const flatSignals = allSignalsFlat();
    const stopExp = {
      S0: stopExpGroupStat('S0', flatSignals),
      S1: stopExpGroupStat('S1', flatSignals),
      untagged: flatSignals.filter((s) => s.stopExp !== 'S0' && s.stopExp !== 'S1').length,
    };
    // تجربة مناطق القيمة: إحصاءات الفئات الثلاث من إشارات السجل كلها — تُعرض في MEMORY.md
    const vzp = {
      NEAR: vzpBucketStat('NEAR', flatSignals),
      MID: vzpBucketStat('MID', flatSignals),
      FAR: vzpBucketStat('FAR', flatSignals),
      untagged: flatSignals.filter((s) => !s.vzpBucket).length,
    };
    return {
      wins,
      losses,
      neutral,
      open,
      total,
      decided,
      accuracy,
      profitFactor,
      expectancy,
      profitFactorNet,
      expectancyNet,
      drop,
      lossPost,
      gate,
      calib,
      calibAdj,
      regime: regimeAgg,
      stopExp,
      vzp,
      perCoin,
      updatedAt: data!.updatedAt,
    };
  }

  static async allRecentSignals(count = 20) {
    await this.ready();
    const all: MemSignal[] = [];
    for (const coin of COINS) {
      const mem = data!.coins[coin.symbol];
      if (mem) all.push(...mem.signals.slice(-count));
    }
    return all.sort((a, b) => b.time - a.time).slice(0, count);
  }

  /**
   * طبقة الفهم: استنتاج حالة الفهم من كل ذاكرة النموذج (المنطق النقي في lib/insight.ts)
   * وتخزينها داخل memory.json — تُستدعى مرة واحدة في نهاية كل دورة جمع.
   */
  static async deriveInsightsNow(): Promise<InsightState> {
    await this.ready();
    const all: MemSignal[] = [];
    for (const coin of COINS) {
      const mem = data!.coins[coin.symbol];
      if (mem) all.push(...mem.signals);
    }
    const state: InsightState = { at: Date.now(), ...deriveInsights(all, FEE_PCT) };
    data!.insights = state;
    await persist(true);
    return state;
  }

  /** آخر حالة فهم مخزنة (للواجهة وAPI) — null قبل أول دورة استنتاج */
  static currentInsights(): InsightState | null {
    return data?.insights ?? null;
  }

  /** بطاقة ارتباط الذاكرة بالنموذج (للواجهة والتوثيق) */
  static modelMeta(): MemoryModelMeta {
    return MODEL_META;
  }

  /**
   * السجل المقروء للذاكرة (data/MEMORY.md) — يُولّد في كل دورة تجميع ويُثبّت على GitHub
   * بجانب الذاكرة الخام: ملف واضح يوثق ارتباطه بالنموذج وإحصاءاته الحية من قيم حقيقية.
   */
  static async memoryMarkdown(): Promise<string> {
    const g = await this.globalStats();
    const recent = await this.allRecentSignals(15);
    const M = MODEL_META;
    const pct = (x: number | null) => (x === null ? '—' : `${(x * 100).toFixed(1)}%`);
    const n2 = (x: number | null | undefined, d = 2) =>
      x === undefined || x === null || !isFinite(x) ? '—' : x.toFixed(d);
    const statusAr: Record<string, string> = {
      win: 'صحيحة',
      loss: 'خاطئة',
      open: 'قيد المتابعة',
      neutral: 'محايدة',
    };
    const L: string[] = [];
    L.push('# ذاكرة النموذج المتراكمة — crypto-signal');
    L.push('');
    L.push(
      '> هذا الملف هو الوجهة المقروءة للذاكرة الخام `data/memory.json`. يُولّد تلقائياً في كل',
      '> دورة تجميع (كل 15 دقيقة) بواسطة `.github/workflows/collect-memory.yml` ويُثبّت في',
      '> المستودع — فسجل التثبيتات (Commits) هو التاريخ الكامل لحياة الذاكرة.'
    );
    L.push('');
    L.push(`آخر تحديث: \`${new Date().toISOString()}\` (UTC)`);
    L.push('');
    L.push('## ارتباط الذاكرة بالنموذج');
    L.push('');
    L.push('هذه الذاكرة تخص محرك التوصيات نفسه، وهي مرتبطة بالنموذج المدقق المستقل للمشروع:');
    L.push('');
    L.push('| البند | القيمة |');
    L.push('| --- | --- |');
    L.push(`| المحرك | ${M.engine} |`);
    L.push(`| المؤشرات الست | ${M.factors} |`);
    L.push(`| عتبة التوصية | ${M.threshold} |`);
    L.push(`| أفق تقييم الإشارة | ${M.horizonBars} شموع × ${M.horizonInterval} |`);
    L.push(`| فترة التهدئة بين الإشارات | ${M.cooldownMinutes} دقيقة |`);
    L.push(`| حد الذاكرة | ${M.maxSignalsPerCoin} إشارة لكل عملة |`);
    L.push(`| الأوزان | ${M.weightsBase} |`);
    L.push(`| حلقة التدريب الذاتي | ${M.learning} |`);
    L.push(`| مصنف الهبوط | ${M.dropClassifier} |`);
    L.push(`| تشريح الخسارة | ${M.lossPostmortem} |`);
    L.push(`| بوابة التوقع الصافي | ${M.evGate ?? '—'} |`);
    L.push(`| طبقة الفهم | ${M.insights ?? '—'} |`);
    L.push(`| تجربة توسيع الوقف | ${M.stopExperiment ?? '—'} |`);
    L.push(`| تجربة مناطق القيمة | ${M.valueZones ?? '—'} |`);
    L.push(`| النموذج المدقق المرتبط | ${M.validatedModel} — ${M.validationDoc} |`);
    L.push(`| مصدر البيانات | ${M.dataSource} |`);
    L.push('');
    L.push('## كيف تُحدّث هذه الذاكرة');
    L.push('');
    L.push(
      'عامل GitHub Actions يعمل كل 15 دقيقة بلا تدخل بشري: تحميل الذاكرة من المستودع ← جلب',
      'أحدث الشموع الحقيقية المغلقة (Binance أولاً ثم مصادر حقيقية بديلة عند انسداده) ← تقييم',
      'الإشارات المفتوحة وتسجيل الإشارات الجديدة ← كتابة `data/memory.json` و`data/MEMORY.md` وتثبيتهما في المستودع. عند فشل',
      'المصادر جميعها تفشل الدورة صراحة ولا تُحدّث الذاكرة — لا تُولّد شموع افتراضية أبداً.'
    );
    L.push('');
    L.push('## ملخص الإحصاءات');
    L.push('');
    L.push('| البند | القيمة |');
    L.push('| --- | --- |');
    L.push(`| إشارة مسجلة | ${g.total} |`);
    L.push(
      `| صحيحة / خاطئة / محايدة / قيد المتابعة | ${g.wins} / ${g.losses} / ${g.neutral} / ${g.open} |`
    );
    L.push(`| دقة الإشارات المحسومة | ${pct(g.accuracy)} |`);
    L.push(`| معامل الربح (قبل الرسوم) | ${n2(g.profitFactor)} |`);
    L.push(`| توقع الأثر لكل إشارة (قبل الرسوم) | ${n2(g.expectancy, 3)}% |`);
    L.push(`| معامل الربح بعد رسوم ${FEE_PCT}% | ${n2(g.profitFactorNet)} |`);
    L.push(`| توقع الأثر بعد رسوم ${FEE_PCT}% | ${n2(g.expectancyNet, 3)}% |`);
    L.push(
      `| دقة مصنف الهبوط | فرصة ${g.drop.oppOk}/${g.drop.oppTotal} · انهيار ${g.drop.collOk}/${g.drop.collTotal} |`
    );
    L.push(
      `| تشريح الخسائر (فرصة / هبوط حاد / تدهور / تشوش) | ${g.lossPost.recover} / ${g.lossPost.plunge} / ${g.lossPost.deteriorate} / ${g.lossPost.chop} من ${g.lossPost.n} مشرّحة |`
    );
    L.push('');
    L.push('## الدقة لكل عملة');
    L.push('');
    L.push('| العملة | إشارات | صحيحة | خاطئة | محايدة | متابعة | الدقة | الثقة | معامل الربح | التوقع |');
    L.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const c of g.perCoin) {
      L.push(
        `| ${c.symbol.replace('USDT', '')} | ${c.stats.total} | ${c.stats.wins} | ${c.stats.losses} | ${c.stats.neutral} | ${c.stats.open} | ${pct(c.stats.accuracy)} | ×${c.stats.trust.toFixed(2)} | ${n2(c.stats.profitFactor)} | ${n2(c.stats.expectancy, 3)}% |`
      );
    }
    L.push('');
    L.push('## معايرة الثقة: الثقة المعلنة مقابل النتائج الفعلية');
    L.push('');
    L.push(
      '> فكرة مستخلصة من منهجية meta-labeling: الثقة التي يعلنها النموذج يجب أن تُقاس —'
    );
    L.push(
      '> إذا لم تكن الدقة الفعلية للنطاق الأعلى أكبر من الدنيا، فالثقة غير معايَرة وتُعدّل عتباتها لاحقاً.'
    );
    L.push('');
    L.push('| نطاق الثقة المعلنة | إشارات محسومة | الدقة الفعلية |');
    L.push('| --- | --- | --- |');
    for (const b of g.calib) {
      L.push(`| ${b.label} | ${b.n} | ${pct(b.acc)} |`);
    }
    L.push('');
    const calibAdjTotal = g.calibAdj.reduce((a, b) => a + b.n, 0);
    if (calibAdjTotal > 0) {
      L.push('## معايرة المعايرة: هل الثقة المعايرة نفسها تصدق؟');
      L.push('');
      L.push(
        '> طبقة الفهم تسجل مع كل إشارة جديدة احتمال النجاح المقيس من السجل قبله (confAdj — انكماش تجريبي بيزي).'
      );
      L.push(
        '> هذا الجدول يقيس دقة confAdj نفسها على النتائج الفعلية — إذا صدقت، صارت الثقة المعايرة مدخل قرار جاهزاً بالدليل لا بالافتراض.'
      );
      L.push('');
      L.push('| نطاق الثقة المعايرة | إشارات محسومة | الدقة الفعلية |');
      L.push('| --- | --- | --- |');
      for (const b of g.calibAdj) {
        if (b.n === 0) continue;
        L.push(`| ${b.label} | ${b.n} | ${pct(b.acc)} |`);
      }
      L.push('');
    }
    L.push('## بوابة التوقع الصافي (مراقبة الجدوى — meta-labeling)');
    L.push('');
    L.push(
      '> المنهجية (López de Prado — meta-labeling): النموذج يصدر الإشارة، والبوابة تقيس من السجل الفعلي',
      '> احتمال صدق كل نطاق ثقة (معايرة empirical-Bayes منكمشة نحو المعدل الأساسي — صارمة مع العينات الصغيرة)',
      '> وتقيس هل توقّع الصفقة يغطي رسومه. دورها الآن مراقبة جدوى دائمة لا حجب تنفيذي:'
    );
    L.push(
      '> القياس الأول على السجل أظهر أن الرسم الثابت أكبر من حافة كل الإشارات مهما اختيرت — فالحجب',
      '> التنفيذي لا يُفعّل حتى يثبت هذا التقرير أن «المسموح» يتفوق صافياً على «المحجوب». حجب التنفيذ',
      '> الفعلي اليوم هو فقط بوابة أدلة الورقي (صفقات كل عملة نفسها) في محرك التداول الورقي.'
    );
    L.push(
      '> التقييم walk-forward: كل إشارة حُكم عليها بمعايرة مبنية من المحسوم قبلها فقط — لا تسريب مستقبلي،',
      '> وكل إشارة جديدة تحمل حكمها لحظة التسجيل (حقول ev وgate في memory.json) للقياس المضاد الدائم.'
    );
    L.push('');
    L.push('| البند | القيمة |');
    L.push('| --- | --- |');
    L.push(
      `| جاهزية البوابة | ${g.gate.resolved >= g.gate.minResolved ? 'جاهزة' : 'قبل اكتمال العينة'} — ${g.gate.resolved} محسومة (الحد ${g.gate.minResolved}) · انكماش α=${g.gate.alpha} |`
    );
    L.push(
      `| مسموح البوابة (لو طبّقت تاريخياً) | ${g.gate.passed.n} صفقة — متوسط صافي ${n2(g.gate.passed.netAvg, 3)}% · مجموع ${n2(g.gate.passed.netSum, 2)}% |`
    );
    L.push(
      `| محجوب البوابة | ${g.gate.blocked.n} صفقة — متوسط صافي ${n2(g.gate.blocked.netAvg, 3)}% · مجموع ${n2(g.gate.blocked.netSum, 2)}% |`
    );
    L.push(`| قبل اكتمال العينة (بلا حكم) | ${g.gate.open} |`);
    let gatePass = 0;
    let gateBlock = 0;
    let gateOpen = 0;
    let gateNone = 0;
    for (const cm of Object.values(data!.coins)) {
      for (const s of cm.signals) {
        if (!s.gate) gateNone++;
        else if (s.gate === 'pass') gatePass++;
        else if (s.gate === 'block') gateBlock++;
        else gateOpen++;
      }
    }
    L.push(
      `| أحكام التسجيل الحية المخزنة | مسموح ${gatePass} · محجوب ${gateBlock} · بلا عينة ${gateOpen} · قبل البوابة ${gateNone} |`
    );
    L.push('');
    L.push('## طبقة الفهم — ماذا استنتج النموذج من ذاكرته');
    L.push('');
    const ins = data!.insights;
    if (ins) {
      L.push(
        `> استنتاج مكتوَل آلياً من الذاكرة الخام في كل دورة جمع (آخر استنتاج: ${new Date(ins.at).toISOString()} UTC) —`
      );
      L.push(
        '> lib/insight.ts دوال نقية من الإشارات المحسومة فقط: كل استنتاج يحمل دليله ورقمه وإجراءه المقترح وشدته — لا افتراضات ولا قيم يدوية.'
      );
      L.push('');
      L.push(ins.summary);
      L.push('');
      L.push('| الشدة | المجال | الاستنتاج | الإجراء المقترح | العينة |');
      L.push('| --- | --- | --- | --- | --- |');
      for (const i of ins.insights) {
        L.push(
          `| ${severityAr(i.severity)} | ${areaAr(i.area)} | ${i.title} — ${i.detail} | ${i.action} | ${i.n} |`
        );
      }
      L.push('');
    } else {
      L.push('> لم تُشتق حالة فهم بعد — تُستنتج في نهاية كل دورة جمع (scripts/collect-memory.ts) وتُخزن هنا وفي memory.json.');
      L.push('');
    }
    L.push('## الدقة حسب التوافق مع نظام 4 ساعات');
    L.push('');
    L.push(
      `> بوابة الاتجاه الأعلى (فكرة الأطر المعلوماتية): الحجب الفعلي ${REGIME_GATE_ENABLED ? 'مفعّل (REGIME_GATE=on)' : 'معطل — وضع القياس فقط، الافتراضي بعد أن أظهر اختبار أ/ب أن الإشارات العكسية رابحة في النافذة الأخيرة'}.`
    );
    L.push('> الجدول يقيس دقة كل مجموعة باستمرار — فعّل البوابة فقط إذا أثبتت النافذة الأطول فائدة.');
    L.push('');
    L.push('| المجموعة | إشارات محسومة | الدقة |');
    L.push('| --- | --- | --- |');
    L.push(`| مع نظام 4 ساعات (متوافقة) | ${g.regime.aligned.n} | ${pct(g.regime.aligned.acc)} |`);
    L.push(`| عكس نظام 4 ساعات (كانت مسموحة قبل البوابة) | ${g.regime.counter.n} | ${pct(g.regime.counter.acc)} |`);
    L.push(`| بلا حكم نظام (FLAT أو قبل التفعيل) | ${g.regime.none.n} | ${pct(g.regime.none.acc)} |`);
    L.push('');
    L.push('## تشريح الخسائر: ماذا حدث بعد الخروج بالوقف؟');
    L.push('');
    L.push(
      '> كل خسارة تُتابع 8 شموع بعد خروج الوقف ليجيب السجل: هل كان الهبوط «فرصة حقيقية»',
      '> ارتد فوق سعر الدخول (وقف مبكر)، أم «هبوطاً حاداً» استمر بعيداً تحت الوقف،',
      '> أم «تدهوراً» بطيئاً، أم «تشوشاً»؟ الإحصاءات تتراكم لتعديل مواضع الوقف لاحقاً.'
    );
    L.push('');
    L.push('| التصنيف | العدد | المعنى |');
    L.push('| --- | --- | --- |');
    L.push(`| فرصة حقيقية (ارتدت لسعر الدخول) | ${g.lossPost.recover} | الوقف استبق حركة صحيحة — مرشح لتوسيع الوقف |`);
    L.push(`| هبوط حاد (استمر نصف مسافة الوقف أبعد) | ${g.lossPost.plunge} | الخروج أنقذ الخسارة من عمق أكبر |`);
    L.push(`| تدهور (أغلق النافذة أخفض من الخروج) | ${g.lossPost.deteriorate} | ضعف هيكلي مستمر بلا انهيار |`);
    L.push(`| تشوش (لا استمرار ولا استعادة) | ${g.lossPost.chop} | حركة عشوائية حول الوقف |`);
    L.push('');
    L.push('## تجربة توسيع الوقف (قياس حي — شرائح متناوبة)');
    L.push('');
    L.push(
      `> الدافع المقيس: ${g.lossPost.recover} من ${g.lossPost.n} خسارة مشرّحة كانت «فرصاً حقيقية» ارتدت لسعر الدخول — وقف 1.5×ATR يستبق حركات صحيحة.`
    );
    L.push(
      '> التصميم (في طبقة تسجيل الإشارات فقط — محرك التوصيات وبواباته لم تُمَس): كل إشارة جديدة تُوسم بالتناوب الصارم:',
      '> S0 أساس بوقف 1.5×ATR كما هو · S1 بوقف موسّع 1.75×ATR والهدف كما هو. الحسم والتشريح يسيران على الوقف',
      '> المُسجَّل لكل إشارة تلقائياً — لا عشوائية ولا انتقاء رجعي، ونتيجة كل مجموعة تتراكم هنا حتى الحكم.'
    );
    L.push('');
    L.push('| المجموعة | مضاعف الوقف | مسجلة | محسومة | الدقة | متوسط صافي % | PF صافي | متوسط عمق الخسارة % | «فرصة حقيقية» من الخسائر |');
    L.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    const stopExpRow = (st: StopExpGroupStat | null, name: string) => {
      if (!st) {
        L.push(`| ${name} | — | 0 | — | — | — | — | — | — |`);
        return;
      }
      L.push(
        `| ${name} | ×${st.stopMult} | ${st.recorded} | ${st.decided} | ${pct(st.accuracy)} | ${n2(st.avgNetPct, 3)} | ${n2(st.pfNet)} | ${n2(st.avgLossDepthPct)} | ${st.recoverSharePct === null ? '—' : `${st.recoverN} (${st.recoverSharePct.toFixed(0)}%)`} |`
      );
    };
    stopExpRow(g.stopExp.S0, 'S0 أساس');
    stopExpRow(g.stopExp.S1, 'S1 تجربة');
    L.push(`| بلا وسم (ما قبل التجربة) | ×1.5 | ${g.stopExp.untagged} | — | — | — | — | — | — |`);
    L.push('');
    L.push('## تجربة مناطق القيمة (قياس شرائحي — بعد الدخول عن POC)');
    L.push('');
    L.push(
      '> الدافع: أدوات مناطق القيمة (Volume Profile / AVWAP) تحتل قمة الترتيبات الشائعة بزعم أن القرب',
      '> من نقطة التحكم POC يحسّن الدخول — والفصل بين الرأي والدليل يمر بالقياس لا بالتبني.'
    );
    L.push(
      '> التصميم (قرائي خالص في طبقة التسجيل — المحرك وبواباته لم تُمَس): كل إشارة تُوسم لحظة تسجيلها',
      '> ببعد |الدخول − POC| بوحدات ATR، حيث POC أثقل شريحة سعرية بحجم التداول في آخر 200 شمعة مغلقة',
      '> حتى شمعة الإشارة (لا تسريب مستقبلي): NEAR أقل من 0.5×ATR · MID بينهما · FAR عند 1.5×ATR وأبعد.',
      '> لا تغيير في القرار ولا الهدف ولا الوقف — نتائج الفئات تتراكم من المحسوم فعلاً حتى يكفي الدليل.'
    );
    L.push('');
    L.push('| الفئة | البعد عن POC | مسجلة | محسومة | الدقة | متوسط صافي % | PF صافي |');
    L.push('| --- | --- | --- | --- | --- | --- | --- |');
    const vzpRow = (st: VzpBucketStat | null, name: string, range: string) => {
      if (!st) {
        L.push(`| ${name} | ${range} | 0 | — | — | — | — |`);
        return;
      }
      L.push(
        `| ${name} | ${range} | ${st.recorded} | ${st.decided} | ${pct(st.accuracy)} | ${n2(st.avgNetPct, 3)} | ${n2(st.pfNet)} |`
      );
    };
    vzpRow(g.vzp.NEAR, 'NEAR قرب القيمة', '< 0.5×ATR');
    vzpRow(g.vzp.MID, 'MID وسط', '0.5–1.5×ATR');
    vzpRow(g.vzp.FAR, 'FAR بعيد عن القيمة', '≥ 1.5×ATR');
    L.push(`| بلا وسم (خارج نافذة الملف أو ما قبل التجربة) | — | ${g.vzp.untagged} | — | — | — | — |`);
    L.push('');
    L.push('## أحدث الإشارات المسجلة (آخر 15)');
    L.push('');
    L.push('| الوقت (UTC) | العملة | الإشارة | الدخول | الهدف | الوقف | الثقة | المعايرة | النتيجة | الأثر |');
    L.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const s of recent) {
      const dec = coinDecimals(s.symbol);
      const pnl =
        s.pnlPct === undefined ? '—' : `${s.pnlPct >= 0 ? '+' : ''}${s.pnlPct.toFixed(2)}%`;
      L.push(
        `| ${new Date(s.time).toISOString()} | ${s.symbol.replace('USDT', '')} | ${s.action === 'BUY' ? 'شراء' : 'بيع'} | ${s.entry.toFixed(dec)} | ${s.target.toFixed(dec)} | ${s.stop.toFixed(dec)} | ${Math.round(s.conf)}% | ${s.confAdj !== undefined ? `${s.confAdj}%` : '—'} | ${statusAr[s.status] ?? s.status} | ${pnl} |`
      );
    }
    L.push('');
    L.push(
      '_تنبيه: الذاكرة سجل قياس حي للنموذج وليست ضمان أداء مستقبلي — كل القيم أعلاه من شموع حقيقية مغلقة فقط._'
    );
    L.push('');
    return L.join('\n');
  }

  static async reset() {
    data = undefined;
    await fs.rm(FILE, { force: true }).catch(() => {});
    await this.ready();
  }
}
