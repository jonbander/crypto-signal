import type { Indicators } from './indicators';
import { classifyMarket, type DropContext } from './context';
import { BASE_WEIGHTS, type Multipliers, type WeightKey } from './learning';
import type { Regime4h } from './regime';
import { regimeAr } from './regime';

export type Verdict = 'BUY' | 'SELL' | 'WAIT';

export interface Factor {
  key: string;
  label: string; // اسم المؤشر بالعربية
  value: number | null;
  display: string; // القيمة للعرض
  verdict: Verdict;
  score: number; // -1..+1
  weight: number;
  note: string; // التفسير بالعربية
}

export interface Levels {
  entry: number;
  target: number;
  stop: number;
}

export interface DecideOpts {
  /** مضاعفات أوزان متعلمة لهذه العملة (من حلقة التدريب الذاتي) */
  mult?: Multipliers | null;
  /** تغير بيتكوين الأخير % — عدوى السوق لمصنف الهبوط */
  btcDropPct?: number;
  /** نظام 4 ساعات من النموذج المدقق — بوابة الاتجاه الأعلى (undefined = لا حكم، تعطيل البوابة) */
  regime4h?: Regime4h | null;
}

export interface Decision {
  action: Verdict;
  score: number;
  confidence: number; // 0..95 قبل تعديل الذاكرة
  agreement: number; // نسبة اتفاق المؤشرات
  factors: Factor[];
  reasons: string[];
  guard: string | null; // حارس التقلب
  levels: Levels | null;
  atr: number;
  ctx: DropContext | null; // سياق الهبوط: فرصة أم انهيار
  weightsUsed: 'base' | 'learned'; // هل استخدم القرار أوزاناً متعلمة؟
  regime: Regime4h | null; // نظام 4 ساعات لحظة القرار (null = لم يتوفر حكم)
  regimeGuard: string | null; // حارس الاتجاه الأعلى
}

export const BUY_TH = 0.3; // عتبة إصدار توصية

/**
 * أدنى مسافة للهدف % من سعر الدخول — الرسوم 0.20% ذهاباً وإياباً تأكل الأهداف الصغيرة.
 * معطل افتراضياً (0): على 280 إشارة حية رفع الحد إلى 0.6% جعل الصافي ~0 (PF 1.04) لا أكثر،
 * والعتبة مختارة بأثر رجعي على نفس العينة — فعّله (MIN_TARGET_PCT=0.6) فقط بعد قياس أ/ب عبر scripts/eval-engine.ts.
 */
export const MIN_TARGET_PCT = Number(process.env.MIN_TARGET_PCT ?? 0) || 0;

function clamp(x: number, a: number, b: number) {
  return Math.max(a, Math.min(b, x));
}
const f2 = (x: number) => (isFinite(x) ? x.toFixed(2) : '—');

function verdictOf(score: number): Verdict {
  if (score >= 0.12) return 'BUY';
  if (score <= -0.12) return 'SELL';
  return 'WAIT';
}

/**
 * يقرر التوصية عند الشمعة رقم i بناءً على المؤشرات المحسوبة مسبقاً.
 * الفلسفة: مؤشرات الاتجاه والزخم (MACD، EMA، متوسط 50، الزخم) تحدد الاتجاه،
 * والمؤشرات العكسية (RSI وبولينجر) تُستخدم فقط "داخل" الاتجاه لالتقاط توقيت الدخول:
 * شراء عند التصحيح في الاتجاه الصاعد، وبيع عند الارتداد في الاتجاه الهابط.
 *
 * فوق ذلك:
 * - مصنف سياق الهبوط يميز «التصحيح الصحي» عن «الانهيار»: انهيار محتمل يحظر الشراء
 *   مؤقتاً حتى لو بدا المجموع إيجابياً (حماية من التقاط السكين الساقطة)، وفرصة صحية
 *   داخل اتجاه صاعد ترفع ثقة الشراء.
 * - أوزان المؤشرات قد تكون متعلمة لكل عملة من حلقة التدريب الذاتي (opts.mult).
 */
export function decideAt(
  ind: Indicators,
  i: number,
  th: number = BUY_TH,
  opts: DecideOpts = {}
): Decision {
  const c = ind.close[i];
  const atrV = isFinite(ind.atr14[i]) ? ind.atr14[i] : c * 0.015;
  const mult = opts.mult;
  const W = (k: WeightKey): number => BASE_WEIGHTS[k] * (mult?.[k] ?? 1);
  const factors: Factor[] = [];

  // اتجاه الاترند المحلي (أساس البوابة للمؤشرات العكسية)
  const e9 = ind.ema9[i];
  const e21 = ind.ema21[i];
  const upTrend = e9 >= e21;
  const s50 = ind.sma50[i];
  const trendUpOverall = isFinite(s50) ? c >= s50 : upTrend;

  // 1) مؤشر القوة النسبية RSI — عكسي مُبوَّب داخل الاتجاه
  const r = ind.rsi14[i];
  let rsiScore = 0;
  let rsiNote: string;
  if (isFinite(r)) {
    const raw = clamp((50 - r) / 20, -1, 1); // إيجابي عند الضعف، سلبي عند القوة
    rsiScore = upTrend ? Math.max(0, raw) : Math.min(0, raw);
  }
  if (upTrend) {
    if (r <= 42) rsiNote = `داخل اتجاه صاعد: القوة النسبية ${f2(r)} — تصحيح مناسب لتوقيت الشراء`;
    else if (r >= 65) rsiNote = `داخل اتجاه صاعد: القوة النسبية ${f2(r)} — ممتدة، الأفضل انتظار تصحيح`;
    else rsiNote = `القوة النسبية ${f2(r)} — مستوى متوازن داخل الاتجاه الصاعد`;
  } else {
    if (r >= 58) rsiNote = `داخل اتجاه هابط: القوة النسبية ${f2(r)} — ارتداد مناسب لتوقيت البيع`;
    else if (r <= 35) rsiNote = `داخل اتجاه هابط: القوة النسبية ${f2(r)} — ممتدة هبوطاً، الأفضل انتظار ارتداد`;
    else rsiNote = `القوة النسبية ${f2(r)} — مستوى متوازن داخل الاتجاه الهابط`;
  }
  factors.push({
    key: 'rsi',
    label: 'القوة النسبية RSI',
    value: isFinite(r) ? r : null,
    display: isFinite(r) ? f2(r) : '—',
    verdict: verdictOf(rsiScore),
    score: rsiScore,
    weight: W('rsi'),
    note: rsiNote,
  });

  // 2) MACD — زخم
  const h = ind.macd.hist[i];
  const hPrev = i > 0 ? ind.macd.hist[i - 1] : h;
  let macdScore: number;
  if (h > 0) macdScore = h >= hPrev ? 0.85 : 0.3;
  else macdScore = h <= hPrev ? -0.85 : -0.3;
  let macdNote: string;
  const crossed = h > 0 !== hPrev > 0;
  if (crossed) {
    macdNote = h > 0 ? 'تقاطع MACD حديث صاعد — بداية زخم شراء قوي' : 'تقاطع MACD حديث هابط — بداية زخم بيع قوي';
    macdScore = h > 0 ? 1 : -1;
  } else {
    macdNote = h > 0
      ? `هستوجرام إيجابي ${h >= hPrev ? 'ويتقدم' : 'لكنه يتباطأ'} — زخم صاعد`
      : `هستوجرام سلبي ${h <= hPrev ? 'ويتعمق' : 'لكنه يتحسّن'} — زخم هابط`;
  }
  factors.push({
    key: 'macd',
    label: 'MACD',
    value: isFinite(h) ? h : null,
    display: isFinite(h) ? h.toFixed(ind.close[i] > 100 ? 2 : 4) : '—',
    verdict: verdictOf(macdScore),
    score: macdScore,
    weight: W('macd'),
    note: macdNote,
  });

  // 3) تقاطع المتوسطين EMA9/EMA21 — اتجاه قصير
  const gap = e9 - e21;
  let emaScore = clamp(gap / (atrV * 0.9), -1, 1);
  const gapPct = e21 !== 0 ? (gap / e21) * 100 : 0;
  const emaNote = gap > 0
    ? `EMA9 فوق EMA21 بفارق ${Math.abs(gapPct).toFixed(2)}% — اتجاه قصير صاعد`
    : gap < 0
      ? `EMA9 تحت EMA21 بفارق ${Math.abs(gapPct).toFixed(2)}% — اتجاه قصير هابط`
      : 'المتوسطان متلاقيان — الاتجاه غير محدد';
  factors.push({
    key: 'ema',
    label: 'تقاطع EMA9/EMA21',
    value: isFinite(gap) ? gap : null,
    display: isFinite(gapPct) ? `${gapPct >= 0 ? '+' : ''}${gapPct.toFixed(2)}%` : '—',
    verdict: verdictOf(emaScore),
    score: emaScore,
    weight: W('ema'),
    note: emaNote,
  });

  // 4) الاتجاه العام مقابل متوسط 50
  let trendScore = isFinite(s50) ? clamp((c - s50) / (atrV * 2.5), -1, 1) : 0;
  const trendNote = isFinite(s50)
    ? c > s50
      ? 'السعر فوق متوسط 50 شمعة — الاتجاه العام يدعم الشراء'
      : 'السعر تحت متوسط 50 شمعة — الاتجاه العام يرجّح الحذر'
    : 'بيانات غير كافية للمتوسط طويل المدى';
  factors.push({
    key: 'trend',
    label: 'متوسط 50 (الاتجاه)',
    value: isFinite(s50) ? ((c - s50) / (s50 || 1)) * 100 : null,
    display: isFinite(s50)
      ? `${c > s50 ? '+' : ''}${(((c - s50) / (s50 || 1)) * 100).toFixed(2)}%`
      : '—',
    verdict: verdictOf(trendScore),
    score: trendScore,
    weight: W('trend'),
    note: trendNote,
  });

  // 5) نطاق بولينجر — عكسي مُبوَّب داخل الاتجاه
  const pb = ind.bb.pctB[i];
  let bbScore = 0;
  let bbNote: string;
  if (isFinite(pb)) {
    const raw = clamp((0.5 - pb) * 2.2, -1, 1);
    bbScore = upTrend ? Math.max(0, raw) : Math.min(0, raw);
    if (upTrend) {
      bbNote = pb <= 0.15
        ? `السعر قرب الحد الأدنى من بولينجر داخل اتجاه صاعد (%B=${f2(pb)}) — نقطة توقيت شراء`
        : pb >= 0.9
          ? `السعر ملتصق بالحد الأعلى داخل اتجاه صاعد (%B=${f2(pb)}) — دخول متأخر`
          : `موقع طبيعي داخل النطاق (%B=${f2(pb)})`;
    } else {
      bbNote = pb >= 0.85
        ? `السعر قرب الحد الأعلى من بولينجر داخل اتجاه هابط (%B=${f2(pb)}) — نقطة توقيت بيع`
        : pb <= 0.1
          ? `السعر ملتصق بالحد الأدنى داخل اتجاه هابط (%B=${f2(pb)}) — دخول متأخر`
          : `موقع طبيعي داخل النطاق (%B=${f2(pb)})`;
    }
  } else {
    bbNote = 'بيانات غير كافية';
  }
  factors.push({
    key: 'bb',
    label: 'نطاق بولينجر',
    value: isFinite(pb) ? pb : null,
    display: isFinite(pb) ? f2(pb) : '—',
    verdict: verdictOf(bbScore),
    score: bbScore,
    weight: W('bb'),
    note: bbNote,
  });

  // 6) زخم 10 شموع
  const rc = ind.roc10[i];
  let rocScore = isFinite(rc) ? clamp(rc / 2.5, -1, 1) : 0;
  const rocNote = isFinite(rc)
    ? `زخم آخر 10 شموع ${rc >= 0 ? 'صاعد' : 'هبوطي'} (${rc >= 0 ? '+' : ''}${rc.toFixed(2)}%)`
    : 'بيانات غير كافية للزخم';
  factors.push({
    key: 'roc',
    label: 'الزخم (10 شموع)',
    value: isFinite(rc) ? rc : null,
    display: isFinite(rc) ? `${rc >= 0 ? '+' : ''}${rc.toFixed(2)}%` : '—',
    verdict: verdictOf(rocScore),
    score: rocScore,
    weight: W('roc'),
    note: rocNote,
  });

  // الدرجة المجمّعة الموزونة
  let wsum = 0;
  let ssum = 0;
  for (const f of factors) {
    if (!isFinite(f.score)) continue;
    wsum += f.weight;
    ssum += f.weight * f.score;
  }
  const score = wsum > 0 ? ssum / wsum : 0;

  // حارس التقلب: تقلب غير طبيعي -> انتظار
  const atrPrev = i >= 14 ? ind.atr14[i - 14] : NaN;
  const atrRatio = isFinite(atrPrev) && atrPrev > 0 ? atrV / atrPrev : 1;
  let guard: string | null = null;
  if (atrRatio > 2.2 && Math.abs(score) < 0.6) {
    guard = `تقلب غير طبيعي (ATR ×${atrRatio.toFixed(1)}) — الانتظار أفضل الآن`;
  }

  // سياق الهبوط: فرصة أم انهيار؟
  const ctx = classifyMarket(ind, i, opts.btcDropPct);

  let action: Verdict = guard
    ? 'WAIT'
    : score >= th
      ? 'BUY'
      : score <= -th
        ? 'SELL'
        : 'WAIT';

  // عامل إضافي: توافق الاتجاهين قصير وطويل المدى (بوابة أمان)
  if (!guard && action === 'BUY' && !trendUpOverall && score < 0.55) {
    action = 'WAIT';
  }
  if (!guard && action === 'SELL' && trendUpOverall && score > -0.55) {
    action = 'WAIT';
  }

  // حارس الهبوط: انهيار محتمل يحظر الشراء — لا التقاط للسكين الساقطة
  const knife =
    ctx.verdict === 'collapse' || (ctx.verdict === 'warning' && ctx.score <= -0.15);
  if (!guard && action === 'BUY' && knife && score < 0.6) {
    action = 'WAIT';
  }

  // حارس الاتجاه الأعلى: إشارات 15 دقيقة لا تقاتل نظام 4 ساعات.
  // (فكرة «الأطر المعلوماتية» المجرّبة في المشاريع المفتوحة الرصيدة: قرار الإطار
  // الأدنى يُقيَّد باتجاه الإطار الأعلى — والنموذج المدقق هنا أثبت أن الربح
  // يأتي من التداول مع النظام لا ضده). الاستثناء الوحيد: درجة استثنائية >= 0.6
  // تعبر البوابة — تصحيح قوي جداً داخل نظام هابط قد يكون فرصة خروج لا دخول.
  const regime = opts.regime4h ?? null;
  let regimeGuard: string | null = null;
  if (!guard && regime) {
    if (action === 'BUY' && regime === 'SHORT' && score < 0.6) {
      regimeGuard = `نظام 4 ساعات هابط — شراء عكس الاتجاه الأعلى محجوب (الدرجة ${f2(score)} دون عتبة الاستثناء)`;
    } else if (action === 'SELL' && regime === 'LONG' && score > -0.6) {
      regimeGuard = `نظام 4 ساعات صاعد — بيع عكس الاتجاه الأعلى محجوب (الدرجة ${f2(score)} دون عتبة الاستثناء)`;
    }
  }
  if (regimeGuard) action = 'WAIT';

  // مرشح مسافة الهدف: هدف أصغر من حد الرسوم لا قيمة له
  let costGuard: string | null = null;
  if (MIN_TARGET_PCT > 0 && action !== 'WAIT' && c > 0) {
    const targetPct = ((1.5 * atrV) / c) * 100;
    if (targetPct < MIN_TARGET_PCT) {
      costGuard = `الهدف ${targetPct.toFixed(2)}% أصغر من الحد ${MIN_TARGET_PCT}% — تأكله الرسوم`;
      action = 'WAIT';
    }
  }

  // نسبة اتفاق المؤشرات مع الاتجاه
  const dirSign = action === 'BUY' ? 1 : action === 'SELL' ? -1 : 0;
  let agreeW = 0;
  if (dirSign !== 0) {
    for (const f of factors) {
      if (Math.sign(f.score) === dirSign && Math.abs(f.score) >= 0.15) agreeW += f.weight;
    }
    agreeW /= wsum;
  } else {
    for (const f of factors) {
      if (Math.abs(f.score) < 0.15) agreeW += f.weight;
    }
    agreeW /= wsum;
  }

  let confidence = Math.round(30 + 65 * clamp(Math.abs(score) / 0.75, 0, 1));
  if (action === 'BUY' && ctx.verdict === 'opportunity') {
    confidence = Math.min(95, confidence + 6);
  }
  // علاوة توافق مع نظام 4 ساعات: إشارة مع الاتجاه الأعلى تاريخياً أدنى خطورة
  if ((action === 'BUY' && regime === 'LONG') || (action === 'SELL' && regime === 'SHORT')) {
    confidence = Math.min(95, confidence + 4);
  }

  // الأسباب: أقوى العوامل المساهمة + سياق الهبوط
  const reasons: string[] = [];
  if (guard) reasons.push(guard);
  const sorted = [...factors].sort((a, b) => Math.abs(b.score * b.weight) - Math.abs(a.score * a.weight));
  if (action === 'WAIT') {
    if (knife && score >= th * 0.8) {
      reasons.push(`حارس الهبوط: ${ctx.label} — المجموع يرجّح الشراء لكن سياق الهبوط يمنعه حتى يستقر السعر`);
    } else if (!guard) {
      reasons.push('لا يوجد اتفاق كافٍ بين المؤشرات على اتجاه واضح — الانتظار حتى تتضح الإشارة أفضل');
    }
    for (const f of sorted.slice(0, 2)) {
      if (Math.abs(f.score) < 0.1) reasons.push(`${f.label}: ${f.note}`);
    }
  } else {
    for (const f of sorted) {
      if (Math.sign(f.score) === dirSign && Math.abs(f.score * f.weight) >= 0.2) {
        reasons.push(`${f.label}: ${f.note}`);
      }
    }
  }
  if (action === 'BUY' && ctx.verdict === 'opportunity') {
    reasons.push(`سياق الهبوط: ${ctx.label} — ${ctx.reasons[0] ?? 'الهبوط يجري داخل اتجاه صاعد سليم'}`);
  } else if (action === 'WAIT' && knife) {
    reasons.push(`سياق الهبوط: ${ctx.label} — ${ctx.reasons[0] ?? ''}`);
  }
  if (regimeGuard) reasons.push(regimeGuard);
  if (costGuard) reasons.push(costGuard);
  if (regime && action !== 'WAIT') {
    reasons.push(`نظام 4 ساعات: ${regimeAr(regime)} — الإشارة متوافقة مع الاتجاه الأعلى`);
  }

  // المستويات عند إصدار توصية فعلية (هدف ووقف متناظران بمقدار التقلب الحقيقي)
  let levels: Levels | null = null;
  if (action === 'BUY') {
    levels = { entry: c, target: c + 1.5 * atrV, stop: c - 1.5 * atrV };
  } else if (action === 'SELL') {
    levels = { entry: c, target: c - 1.5 * atrV, stop: c + 1.5 * atrV };
  }

  const weightsUsed: 'base' | 'learned' = mult && Object.keys(mult).length > 0 ? 'learned' : 'base';

  return {
    action,
    score,
    confidence,
    agreement: agreeW,
    factors,
    reasons,
    guard,
    levels,
    atr: atrV,
    ctx,
    weightsUsed,
    regime,
    regimeGuard,
  };
}

export function verdictAr(v: Verdict): string {
  return v === 'BUY' ? 'شراء' : v === 'SELL' ? 'بيع' : 'انتظار';
}
