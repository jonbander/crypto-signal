// بوابة التوقع الصافي — meta-labeling والتنفيذ الشرطي
//
// المنهجية (López de Prado — Advances in Financial Machine Learning؛ وبنية meta-labeling
// كما صاغتها Meyer/Joubert/Alfeus في Journal of Financial Data Science 2022):
// النموذج الأول يصدر الإشارة (شراء/بيع بثقة معلنة)، وطبقة ثانية تقيس من السجل الفعلي
// احتمال صدق الإشارة لكل نطاق ثقة، ولا تسمح بالتنفيذ إلا لتوقع صافٍ موجب بعد الرسوم.
// هذا هو المعالج المعاصر لثقل رسوم الأطر القصيرة: الاستراتيجية قد تكون رابحة إجمالاً
// ويقلبها الرسم الثابت — العلاج تنفيذ شرطي يرفع الجودة لكل صفقة بدل مضاعفة عددها.
//
// لماذا empirical-Bayes لا انحدار أحادي (isotonic)؟
// الانحدار الأحادي المعياري يفرط في التعديل تحت عينات صغيرة (نحو 300 إشارة محسومة لدينا
// موزعة على عملات ودلاء)، والمعايرة بحاجة إلى تنبؤات خارج العينة. هنا نستخدم دلاء ثقة
// منكمشة نحو المعدل الأساسي (انكماش Bayes ببعد احتمال α) — فالدلو الفارغ أو الشبه فارغ
// يعود إلى المعدل الأساسي بدل أن يدّعي كمالاً من إشارتين. وشرط «خارج العينة» تحققه
// طبيعياً: الحكم لحظة التسجيل يُبنى من الإشارات المحسومة قبله فقط، والتقييم التاريخي
// walk-forward بترتيب لحظات الحسم — لا تسريب مستقبلي في أي مسار.
//
// الدور الحالي للبوابة: مراقبة جدوى دائمة (قياس فقط). كل إشارة تحمل حكمها
// (مسموح/محجوب) وتقرير walk-forward في MEMORY.md يبين هل «المسموح» يتفوق صافياً
// على «المحجوب». القياس الأول على 252 إشارة حقيقية أظهر أن الرسم 0.2% أكبر من حافة
// كل الإشارات مهما اختيرت — فالحجب التنفيذي من هذه البوابة لا يُفعّل حتى يثبت
// التقرير أن المسموح يربح صافياً؛ حين تتحسن الحافة (تعلّم الأوزان/أنظمة أفضل)
// تنقلب الأرقام تلقائياً ويظهر ذلك هنا أولاً. حجب التنفيذ الفعلي اليوم هو فقط
// بوابة أدلة الورقي في lib/paper.ts (القائمة على صفقات الاستراتيجية نفسها).

/** عينة معايرة: إشارة محسومة (رابحة أو خاسرة) بثقتها وأثرها ولحظة حسمها */
export interface GateSample {
  /** الثقة المعلنة لحظة الإصدار (0-100) */
  conf: number;
  /** الأثر % قبل الرسوم — موجب للرابح وسالب للخاسر */
  pnlPct: number;
  /** لحظة حسم الإشارة (ms) — أساس ترتيب walk-forward */
  exitTime: number;
}

/** حكم البوابة: pass = توقع صافٍ موجب · block = توقع صافٍ سالب · open = العينة لم تكتمل بعد */
export type GateVerdict = 'pass' | 'block' | 'open';

/** أدنى عدد إشارات محسومة قبل أن يصدر للحكم رأي — دونه البوابة مفتوحة بلا حكم */
export const GATE_MIN_RESOLVED = 20;
/** بُعد احتمال الانكماش (عدد إشارات وهمية بمعدل الأساس) — يحدد صرامة العينات الصغيرة */
export const GATE_ALPHA = 12;
/**
 * حدود دلاء الثقة — ثابتة للجميع لتكون المقارنة عبر الزمن موثوقة.
 * الدلاء بعرض 10 نقاط ثقة، والدلو الأول يجمع ما دون 40 لأن النموذج لا يصدر عملياً دون ~50.
 */
export const GATE_BUCKET_EDGES = [0, 40, 50, 60, 70, 80, 90, 100.0001] as const;

/** دلو الثقة لقيمة معلنة — دالة نقية قابلة للاختبار */
export function bucketIdxOf(conf: number): number {
  if (!isFinite(conf)) return 0;
  for (let i = GATE_BUCKET_EDGES.length - 2; i >= 0; i--) {
    if (conf >= GATE_BUCKET_EDGES[i]) return i;
  }
  return 0;
}

export interface EvEstimate {
  /** احتمال النجاح المعايَر (منكمش نحو المعدل الأساسي) */
  p: number;
  /** متوسط حجم الرابح % (عيني، عام عبر كل الدلاء — الأحجام مستقرة والاحتمال هو ما يختلف) */
  winSize: number;
  /** متوسط حجم الخاسر |%| (عيني عام) */
  lossSize: number;
  /** التوقع الصافي المتوقع % = p·رابح − (1−p)·خاسر − رسم */
  ev: number;
  /** هل اكتملت العينة الدنيا للحكم؟ */
  ready: boolean;
  /** عدد إشارات الدلو قبل الانكماش */
  nBucket: number;
  /** عدد الإشارات المحسومة الكلي في العينة */
  resolved: number;
  verdict: GateVerdict;
}

/**
 * تقدير التوقع الصافي لإشارة بثقة معلنة من عينة إشارات محسومة.
 * دالة نقية: لا تلمس أي حالة — الذاكرة تستدعيها بعارضها السابق فقط عند التسجيل،
 * والتقييم التاريخي يستدعيها بعارض متزايد (walk-forward).
 */
export function calibrateEv(samples: GateSample[], conf: number, feePct: number): EvEstimate {
  const resolved = samples.length;
  const wins = samples.filter((s) => s.pnlPct > 0);
  const losses = samples.filter((s) => s.pnlPct <= 0);
  // المعدل الأساسي: نجاح السجل كله — مرجع الانكماش للدلاء الصغيرة
  const base = resolved > 0 ? wins.length / resolved : 0;
  // أحجام الرابح والخاسر عامة (لا لكل دلو): مستقرة عالمياً والدلو يحكم الاحتمال وحده
  const winSize = wins.length > 0 ? wins.reduce((a, s) => a + s.pnlPct, 0) / wins.length : 0;
  const lossSize =
    losses.length > 0 ? losses.reduce((a, s) => a + Math.abs(s.pnlPct), 0) / losses.length : 0;
  const bi = bucketIdxOf(conf);
  const inB = samples.filter((s) => bucketIdxOf(s.conf) === bi);
  const nBucket = inB.length;
  const wBucket = inB.filter((s) => s.pnlPct > 0).length;
  // انكماش empirical-Bayes: الدلو الفارغ يعود للمعدل الأساسي كلياً، والدلو الكبير يكاد لا يُنكمش
  const p = nBucket + GATE_ALPHA > 0 ? (wBucket + GATE_ALPHA * base) / (nBucket + GATE_ALPHA) : base;
  const ev = p * winSize - (1 - p) * lossSize - feePct;
  const ready = resolved >= GATE_MIN_RESOLVED;
  const verdict: GateVerdict = !ready ? 'open' : ev > 0 ? 'pass' : 'block';
  return { p, winSize, lossSize, ev, ready, nBucket, resolved, verdict };
}

export interface GateGroup {
  n: number;
  netSum: number;
  netAvg: number | null;
}

export interface GateReport {
  feePct: number;
  minResolved: number;
  alpha: number;
  resolved: number;
  /** إشارات صدر قبل اكتمال العينة — بلا حكم (بلا حجب ولا تنفيذ مشروط) */
  open: number;
  /** ما كان سيمر عبر البوابة تاريخياً وتصافيه الصافي بعد الرسوم */
  passed: GateGroup;
  /** ما كان ستحجبه البوابة وتصافيه الصافي بعد الرسوم */
  blocked: GateGroup;
}

const group = (): GateGroup => ({ n: 0, netSum: 0, netAvg: null });

/**
 * التقييم التاريخي الصادق للبوابة على السجل الكامل (walk-forward):
 * كل إشارة تُحكم بمعايرة مبنية من الإشارات المحسومة قبله لحظة حسمه فقط —
 * بما يعيد إنتاج ما كانت ستقوله البوابة في الحياة، دون أي تسريب مستقبلي.
 * الرد يبين الصافي بعد الرسوم لمسموح البوابة مقابل محجوبها — أي هل البوابة نفسها
 * تستحق التفعيل، بدليل من التاريخ لا بافتراض.
 */
export function walkForwardGate(samples: GateSample[], feePct: number): GateReport {
  const sorted = [...samples].sort((a, b) => a.exitTime - b.exitTime);
  const passed = group();
  const blocked = group();
  let open = 0;
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    // العارض السابق: المحسومة قبل لحظة حسم هذه الإشارة (التعادلات تُستبعد — لا افتراض ترتيب)
    const prior = sorted.slice(0, i).filter((s) => s.exitTime < cur.exitTime);
    const est = calibrateEv(prior, cur.conf, feePct);
    const net = cur.pnlPct - feePct;
    if (est.verdict === 'pass') {
      passed.n++;
      passed.netSum += net;
    } else if (est.verdict === 'block') {
      blocked.n++;
      blocked.netSum += net;
    } else {
      open++;
    }
  }
  return {
    feePct,
    minResolved: GATE_MIN_RESOLVED,
    alpha: GATE_ALPHA,
    resolved: sorted.length,
    open,
    passed: { ...passed, netAvg: passed.n > 0 ? passed.netSum / passed.n : null },
    blocked: { ...blocked, netAvg: blocked.n > 0 ? blocked.netSum / blocked.n : null },
  };
}
