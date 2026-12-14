import type { Indicators } from './indicators';

/**
 * مصنف سياق الهبوط — فرصة أم انهيار؟
 *
 * الفكرة (ملاحظة المؤسس): لا يكفي أن يرى النموذج أن السعر يهبط، بل يجب أن يفهم
 * هل هذا الهبوط «فرصة شراء صحية» أم «احتمال انهيار» يستوجب الحذر.
 *
 * الأدلة المستخدمة:
 * - عمق الهبوط بوحدة التقلب الحقيقي (ATR) بدل نسبة ثابتة
 * - سرعة الهبوط في آخر 6 شموع
 * - سلوك حجم شموع البيع: بيع متراجع (تصحيح) أم بيع ذعر (انهيار)
 * - البنية: السعر فوق/تحت متوسط 50 وميله، وكسر قاع آخر 20 شمعة
 * - الامتصاص: ذيول سفلية طويلة تعني مشترين يدافعون عن المستوى
 * - عدوى السوق: هبوط بيتكوين نفسه يجر بقية العملات
 *
 * دقة هذا التصنيف تُقاس لاحقاً في الذاكرة (حقل dropOk): كل توصية تصدر أثناء
 * سياق «فرصة» أو «انهيار» تُقارن بحركة السعر الفعلية، فتتراكم دقة المصنف
 * وتتحول مادة تدريب لتطوير النموذج.
 */

export type DropVerdict = 'none' | 'opportunity' | 'pullback' | 'warning' | 'collapse';

export interface DropFeatures {
  dropAtr: number; // عمق الهبوط من القمة بوحدة ATR
  dropPct: number; // نسبة الهبوط من القمة %
  speedPct: number; // تغير آخر 6 شموع %
  volumeRatio: number; // متوسط حجم شموع الهبوط مقابل المتوسط العام
  belowMa50: boolean;
  ma50SlopeDown: boolean;
  brokeSwingLow: boolean;
  absorption: number; // نسبة شموع الامتصاص (ذيول سفلية) في آخر 5 شموع
  btcDropPct: number | null; // تغير بيتكوين آخر 6 شموع (عدوى السوق)
}

export interface DropContext {
  verdict: DropVerdict;
  score: number; // -1 انهيار واضح .. +1 فرصة صحية واضحة
  label: string;
  reasons: string[];
  features: DropFeatures;
}

const PEAK_LOOKBACK = 30;
const SWING_LOOKBACK = 20;
const SPEED_CANDLES = 6;
const R2 = (x: number) => Number(x.toFixed(2));

function noContext(btcDropPct?: number, dropAtr = 0, dropPct = 0): DropContext {
  return {
    verdict: 'none',
    score: 0,
    label: 'لا يوجد هبوط ملحوظ',
    reasons: [],
    features: {
      dropAtr: R2(dropAtr),
      dropPct: R2(dropPct),
      speedPct: 0,
      volumeRatio: 1,
      belowMa50: false,
      ma50SlopeDown: false,
      brokeSwingLow: false,
      absorption: 0,
      btcDropPct: btcDropPct ?? null,
    },
  };
}

/** يصنف سياق السعر الحالي: هل الهبوط الأخير فرصة أم انهيار؟ */
export function classifyMarket(ind: Indicators, i: number, btcDropPct?: number): DropContext {
  const c = ind.close[i];
  const atrV = ind.atr14[i];
  if (i < 60 || !isFinite(atrV) || atrV <= 0) return noContext(btcDropPct);

  // 1) القمة الأخيرة وعمق الهبوط
  let peak = -Infinity;
  for (let j = Math.max(0, i - PEAK_LOOKBACK); j <= i; j++) {
    if (isFinite(ind.high[j]) && ind.high[j] > peak) peak = ind.high[j];
  }
  if (!isFinite(peak) || peak <= 0) return noContext(btcDropPct);
  const dropPct = ((peak - c) / peak) * 100;
  const dropAtr = (peak - c) / atrV;
  if (dropAtr < 0.8 && dropPct < 0.8) return noContext(btcDropPct, dropAtr, dropPct);

  // 2) سرعة الهبوط
  const speedBase = ind.close[Math.max(0, i - SPEED_CANDLES)];
  const speedPct = speedBase > 0 ? ((c - speedBase) / speedBase) * 100 : 0;

  // 3) حجم شموع البيع مقابل المتوسط العام
  const vAvg = ind.volume.slice(Math.max(0, i - 20), i).reduce((a, b) => a + (isFinite(b) ? b : 0), 0) / 20;
  let downSum = 0;
  let downN = 0;
  for (let j = i; j > Math.max(0, i - 6); j--) {
    if (ind.close[j] < ind.close[j - 1] && isFinite(ind.volume[j])) {
      downSum += ind.volume[j];
      downN++;
    }
  }
  const volumeRatio = downN >= 2 && vAvg > 0 ? downSum / downN / vAvg : 0.8;

  // 4) البنية: متوسط 50 وكسر القيعان
  const s50 = ind.sma50[i];
  const s50Prev = ind.sma50[Math.max(0, i - 8)];
  const belowMa50 = isFinite(s50) ? c < s50 : false;
  const ma50SlopeDown = isFinite(s50) && isFinite(s50Prev) ? s50 < s50Prev : false;
  let swingLow = Infinity;
  for (let j = Math.max(0, i - SWING_LOOKBACK); j < i; j++) {
    if (isFinite(ind.low[j]) && ind.low[j] < swingLow) swingLow = ind.low[j];
  }
  const brokeSwingLow = isFinite(swingLow) && c < swingLow;

  // 5) الامتصاص: ذيول سفلية طويلة في آخر 5 شموع (افتتاحية الشمعة تقارب إغلاق سابقتها)
  let absorb = 0;
  for (let j = Math.max(0, i - 4); j <= i; j++) {
    const h = ind.high[j];
    const l = ind.low[j];
    const range = h - l;
    if (range > 0) {
      const op = j > 0 ? ind.close[j - 1] : ind.close[j];
      const lowerWick = Math.min(op, ind.close[j]) - l;
      if (lowerWick >= 0.45 * range) absorb++;
    }
  }
  const absorption = absorb / 5;

  const features: DropFeatures = {
    dropAtr: R2(dropAtr),
    dropPct: R2(dropPct),
    speedPct: R2(speedPct),
    volumeRatio: R2(volumeRatio),
    belowMa50,
    ma50SlopeDown,
    brokeSwingLow,
    absorption: R2(absorption),
    btcDropPct: btcDropPct !== undefined ? R2(btcDropPct) : null,
  };

  // 6) الأدلة الموزونة
  const ev: Array<{ s: number; note: string }> = [];

  // أدلة «فرصة صحية»
  if (!belowMa50 && !ma50SlopeDown) {
    ev.push({ s: 0.3, note: 'الاتجاه العام لا يزال صاعداً (السعر فوق متوسط 50 وميله صاعد) — يدعم قراءة الهبوط كتصحيح' });
  }
  if (volumeRatio < 0.9) {
    ev.push({ s: 0.2, note: `حجم شموع البيع ×${R2(volumeRatio)} من المتوسط فقط — بيع متراجع لا ذعر` });
  }
  if (absorption >= 0.4) {
    ev.push({ s: 0.15, note: 'ذيول سفلية واضحة في آخر الشموع — مشترين يمتصون البيع عند المستوى' });
  }
  if (dropAtr <= 2.5) {
    ev.push({ s: 0.15, note: `عمق الهبوط ${R2(dropAtr)}×ATR — ضمن نطاق التصحيح الطبيعي` });
  } else if (dropAtr > 3.5) {
    ev.push({ s: -0.15, note: `عمق الهبوط ${R2(dropAtr)}×ATR — عمق استثنائي خارج التصحيح المعتاد` });
  }
  const r = ind.rsi14[i];
  if (isFinite(r) && r <= 42) {
    ev.push({ s: 0.1, note: `القوة النسبية ${R2(r)} — تشبع بيعي محلي يدعم ارتداداً` });
  }
  if (btcDropPct !== undefined && btcDropPct > -1) {
    ev.push({ s: 0.1, note: 'بيتكوين مستقر نسبياً — لا ضغط بيع عام يجر السوق' });
  }

  // أدلة «انهيار»
  if (speedPct <= -2.5) {
    ev.push({ s: -0.2, note: `هبوط سريع ${R2(speedPct)}% في آخر ${SPEED_CANDLES} شموع — سرعة غير طبيعية` });
  }
  if (volumeRatio >= 1.8) {
    ev.push({ s: -0.25, note: `حجم شموع البيع ×${R2(volumeRatio)} من المتوسط — بيع ذعر` });
  }
  if (brokeSwingLow) {
    ev.push({ s: -0.25, note: 'السعر كسر قاع آخر 20 شمعة — ضرر هيكلي في بنية السعر' });
  }
  if (belowMa50 && ma50SlopeDown) {
    ev.push({ s: -0.2, note: 'السعر تحت متوسط 50 وميله هابط — بنية اتجاه هابطة قائمة' });
  }
  if (btcDropPct !== undefined && btcDropPct <= -3) {
    ev.push({ s: -0.15, note: `بيتكوين يهبط ${R2(btcDropPct)}% — ضغط بيع عام على السوق كله` });
  }

  const score = Math.max(-1, Math.min(1, ev.reduce((a, e) => a + e.s, 0)));
  const reasons = ev.map((e) => e.note);

  let verdict: DropVerdict;
  let label: string;
  if (score >= 0.3) {
    verdict = 'opportunity';
    label = 'فرصة شراء صحية';
  } else if (score >= 0.05) {
    verdict = 'pullback';
    label = 'تصحيح طبيعي';
  } else if (score > -0.3) {
    verdict = 'warning';
    label = 'هبوط مشوش — حذر';
  } else {
    verdict = 'collapse';
    label = 'احتمال انهيار';
  }

  return { verdict, score: R2(score), label, reasons, features };
}

/** تسمية عربية مختصرة لأي حالة سياق */
export function dropLabelOf(v: DropVerdict): string {
  return v === 'opportunity'
    ? 'فرصة شراء صحية'
    : v === 'pullback'
      ? 'تصحيح طبيعي'
      : v === 'warning'
        ? 'هبوط مشوش — حذر'
        : v === 'collapse'
          ? 'احتمال انهيار'
          : 'لا يوجد هبوط ملحوظ';
}
