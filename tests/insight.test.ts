// اختبارات طبقة الفهم — من القياس المتراكم إلى الاستنتاج
// كل اختبار يبني ذاكرة اصطناعية معروفة الأرقام ويتحقق أن الاستنتاج يطابق الحساب
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveInsights,
  measuredConfidence,
  severityAr,
  areaAr,
  type Insight,
} from '../lib/insight';
import type { MemSignal } from '../lib/memory';

const T0 = 1_733_011_200_000;
const QTR = 900_000; // 15 دقيقة
const FEE = 0.2;

let seq = 0;
function sig(over: Partial<MemSignal> = {}): MemSignal {
  seq++;
  const time = over.time ?? T0 + seq * QTR;
  return {
    id: over.id ?? `S${seq}`,
    symbol: over.symbol ?? 'BTCUSDT',
    action: over.action ?? 'BUY',
    time,
    entry: over.entry ?? 100,
    target: over.target ?? 101.5,
    stop: over.stop ?? 98.5,
    conf: over.conf ?? 60,
    status: over.status ?? 'win',
    ...(over.pnlPct !== undefined ? { pnlPct: over.pnlPct } : {}),
    ...(over.exitTime !== undefined ? { exitTime: over.exitTime } : {}),
    ...(over.exitPrice !== undefined ? { exitPrice: over.exitPrice } : {}),
    ...(over.regime4h !== undefined ? { regime4h: over.regime4h } : {}),
    ...(over.mfe !== undefined ? { mfe: over.mfe } : {}),
    ...(over.mae !== undefined ? { mae: over.mae } : {}),
    ...(over.afterLoss !== undefined ? { afterLoss: over.afterLoss } : {}),
  };
}
const win = (over: Partial<MemSignal> = {}) =>
  sig({ status: 'win', pnlPct: 0.5, exitTime: (over.time ?? T0) + QTR, ...over });
const loss = (over: Partial<MemSignal> = {}) =>
  sig({ status: 'loss', pnlPct: -0.75, exitTime: (over.time ?? T0) + QTR, ...over });

const byKey = (insights: Insight[], key: string): Insight | undefined =>
  insights.find((i) => i.key === key);

describe('اقتصاديات الرسوم — حد التعادل مقابل الدقة الفعلية', () => {
  it('فجوة كبيرة تُنتج استنتاجاً حرجاً بأرقام مطابقة للحساب', () => {
    // 30 إشارة: 12 رابحة +0.5% و18 خاسرة -0.75% -> دقة 40%
    // حد التعادل = (0.75+0.2)/(0.5+0.75) = 76% -> الفجوة 36 نقطة -> حرجة
    const signals = [
      ...Array.from({ length: 12 }, () => win({ pnlPct: 0.5 })),
      ...Array.from({ length: 18 }, () => loss({ pnlPct: -0.75 })),
    ];
    const st = deriveInsights(signals, FEE);
    const econ = byKey(st.insights, 'economics');
    assert.ok(econ, 'يجب أن يظهر استنتاج الاقتصاديات');
    assert.equal(econ.severity, 'critical');
    assert.equal(econ.evidence.accuracy, 0.4);
    assert.equal(econ.evidence.breakEven, 0.76);
    assert.equal(econ.evidence.gapPts, 36);
    // مضاعف الرابح المطلوب: ((1-0.4)*0.75+0.2)/0.4 = 1.625 -> /0.5 = 3.25
    assert.equal(econ.evidence.winMult, 3.25);
    assert.ok(st.summary.includes('36'));
  });

  it('حافة تغطي الرسوم تُنتج استنتاجاً إيجابياً بلا فجوة', () => {
    // رابح 1.5% خاسر 0.5% بدقة 60%: تعادل = (0.5+0.2)/2.0 = 35% < 60%
    const signals = [
      ...Array.from({ length: 24 }, () => win({ pnlPct: 1.5 })),
      ...Array.from({ length: 16 }, () => loss({ pnlPct: -0.5 })),
    ];
    const st = deriveInsights(signals, FEE);
    const econ = byKey(st.insights, 'economics');
    assert.ok(econ);
    assert.equal(econ.severity, 'good');
    assert.equal(econ.evidence.gapPts, -25);
  });
});

describe('معايرة الثقة — صدق النطاقات المعلنة', () => {
  it('نطاق 70–85 بدقة فعلية 25% يُعلن متفائلاً', () => {
    const signals = [
      ...Array.from({ length: 3 }, () => win({ conf: 77, pnlPct: 0.5 })),
      ...Array.from({ length: 9 }, () => loss({ conf: 77, pnlPct: -0.75 })),
      ...Array.from({ length: 12 }, () => win({ conf: 55, pnlPct: 0.5 })),
    ];
    const st = deriveInsights(signals, FEE);
    const cal = byKey(st.insights, 'calibration:70-85');
    assert.ok(cal, 'يجب أن يظهر استنتاج معايرة النطاق 70-85');
    assert.equal(cal.severity, 'warn');
    assert.equal(cal.evidence.actual, 0.25);
    assert.equal(cal.evidence.declared, 0.775);
    assert.equal(cal.n, 12);
  });

  it('دلو صغير دون العينة الدنيا لا يصدر حكماً', () => {
    const signals = [
      ...Array.from({ length: 2 }, () => win({ conf: 77, pnlPct: 0.5 })),
      ...Array.from({ length: 3 }, () => loss({ conf: 77, pnlPct: -0.75 })),
    ];
    const st = deriveInsights(signals, FEE);
    assert.equal(byKey(st.insights, 'calibration:70-85'), undefined);
  });
});

describe('جدوى العملات — الأدلة الخاصة بعد الرسوم', () => {
  it('عملة سالبة صافياً تُحذّر وعملة مجتازة تُبارك', () => {
    const signals = [
      // SOL: 6 رابحة +0.5 و9 خاسرة -0.6 -> PF صافي 1.8/7.2 = 0.25 -> تحذير
      ...Array.from({ length: 6 }, () => win({ symbol: 'SOLUSDT', pnlPct: 0.5 })),
      ...Array.from({ length: 9 }, () => loss({ symbol: 'SOLUSDT', pnlPct: -0.6 })),
      // BTC: 14 رابحة +0.9 و6 خاسرة -0.5 -> PF صافي 9.8/4.2 = 2.33 -> إيجابي
      ...Array.from({ length: 14 }, () => win({ symbol: 'BTCUSDT', pnlPct: 0.9 })),
      ...Array.from({ length: 6 }, () => loss({ symbol: 'BTCUSDT', pnlPct: -0.5 })),
    ];
    const st = deriveInsights(signals, FEE);
    const sol = byKey(st.insights, 'coin:SOLUSDT');
    const btc = byKey(st.insights, 'coin:BTCUSDT');
    assert.ok(sol, 'يجب أن يظهر استنتاج جدوى SOL');
    assert.equal(sol.severity, 'warn');
    assert.equal(sol.evidence.netPf, 0.25);
    assert.equal(sol.evidence.expectancyNet, -0.36);
    assert.ok(btc);
    assert.equal(btc.severity, 'good');
    assert.equal(btc.evidence.netPf, 2.33);
  });

  it('عملة دون العينة الدنيا لا تحصل على حكم', () => {
    const signals = [
      ...Array.from({ length: 5 }, () => win({ symbol: 'XRPUSDT', pnlPct: 0.5 })),
      ...Array.from({ length: 9 }, () => loss({ symbol: 'XRPUSDT', pnlPct: -0.6 })),
    ];
    const st = deriveInsights(signals, FEE);
    assert.equal(byKey(st.insights, 'coin:XRPUSDT'), undefined);
  });
});

describe('نظام 4 ساعات — ثمن الإشارات المعاكسة', () => {
  it('المعاكسة الخاسرة صافياً تُنتج توصية بأدلة تفعيل البوابة', () => {
    // متوافقة: 13 رابحة +0.9 و7 خاسرة -0.55 (دقة 65%)
    const aligned = [
      ...Array.from({ length: 13 }, () => win({ pnlPct: 0.9, regime4h: 'LONG' as const })),
      ...Array.from({ length: 7 }, () => loss({ pnlPct: -0.55, regime4h: 'LONG' as const })),
    ];
    // معاكسة (بيع داخل نظام صاعد): 8 رابحة +0.4 و12 خاسرة -0.65 (دقة 40%، صافي -0.43%)
    const counter = [
      ...Array.from({ length: 8 }, () =>
        win({ action: 'SELL' as const, pnlPct: 0.4, regime4h: 'LONG' as const })
      ),
      ...Array.from({ length: 12 }, () =>
        loss({ action: 'SELL' as const, pnlPct: -0.65, regime4h: 'LONG' as const })
      ),
    ];
    const st = deriveInsights([...aligned, ...counter], FEE);
    const reg = byKey(st.insights, 'regime');
    assert.ok(reg);
    assert.equal(reg.severity, 'warn');
    assert.equal(reg.evidence.alignedAcc, 0.65);
    assert.equal(reg.evidence.counterAcc, 0.4);
    assert.equal(reg.evidence.counterNetExpectancy, -0.43);
  });
});

describe('بنية الخسائر — تشريح ما بعد الوقف', () => {
  it('أغلبية الخسائر المرتدية تُنتج توصية وقف أوسع', () => {
    const mk = (tag: 'recover' | 'plunge' | 'chop') =>
      loss({ pnlPct: -0.55, afterLoss: { tag, reboundPct: 0.8, furtherPct: 0.3 } });
    const signals = [
      ...Array.from({ length: 8 }, () => mk('recover')),
      ...Array.from({ length: 5 }, () => mk('plunge')),
      ...Array.from({ length: 3 }, () => mk('chop')),
    ];
    const st = deriveInsights(signals, FEE);
    const ls = byKey(st.insights, 'loss-structure');
    assert.ok(ls);
    assert.equal(ls.severity, 'warn');
    assert.equal(ls.evidence.recoverShare, 0.5);
  });
});

describe('الأفق — ماذا يهدر MFE/MAE من الحركة', () => {
  it('رابح متحقق صغير مقابل مدى لمسه أكبر يُنتج توصية خروج جزئي', () => {
    const signals = [
      ...Array.from({ length: 20 }, () => win({ pnlPct: 0.5, mfe: 1.2, mae: 0.2 })),
      ...Array.from({ length: 10 }, () => loss({ pnlPct: -0.75, mfe: 0.9, mae: 0.9, stop: 99.25 })),
    ];
    const st = deriveInsights(signals, FEE);
    const hz = byKey(st.insights, 'horizon');
    assert.ok(hz);
    assert.equal(hz.severity, 'warn');
    assert.equal(hz.evidence.avgMfeWin, 1.2);
    assert.equal(hz.evidence.avgWinGross, 0.5);
    assert.equal(hz.evidence.leftOnTable, 0.7);
    // متوسط مسافة الوقف على الخاسر = 0.75% والمفهوم الصحيح لمس 0.9% -> نسبة 1.2
    assert.equal(hz.evidence.ideaRightFirstRatio, 1.2);
  });
});

describe('جاهزية الحجب التنفيذي — قراءة تقرير walk-forward', () => {
  it('مسموح يتفوق صافياً بعد فترة خسائر يُعلن مبرراً', () => {
    // مرحلة أ: 25 خسارة بثقة 75 (دلو 70–80 يمتلئ بالخسائر)
    const phaseA = Array.from({ length: 25 }, (_, i) =>
      loss({ conf: 75, pnlPct: -0.55, time: T0 + i * QTR, exitTime: T0 + (i + 1) * QTR })
    );
    // مرحلة ب: 30 رابحة بثقة 45 (دلو 40–50 نظيف) بعد انتهاء المرحلة الأولى
    const phaseB = Array.from({ length: 30 }, (_, i) =>
      win({ conf: 45, pnlPct: 1.2, time: T0 + (100 + i) * QTR, exitTime: T0 + (101 + i) * QTR })
    );
    const st = deriveInsights([...phaseA, ...phaseB], FEE);
    const gi = byKey(st.insights, 'gate-enforcement');
    assert.ok(gi);
    assert.equal(gi.severity, 'good');
    assert.ok((gi.evidence.passedN ?? 0) >= 20, 'المسموح يجب أن يبلغ العينة الدنيا');
    assert.equal(gi.evidence.passedNetAvg, 1);
  });

  it('بلا تفوق للمسموح تبقى البوابة قياساً (الوضع الراهن)', () => {
    // خسائر متتالية فقط: كل الأحكام block والصافي سالب — لا تفعيل
    const signals = Array.from({ length: 40 }, (_, i) =>
      loss({ conf: 65, pnlPct: -0.6, time: T0 + i * QTR, exitTime: T0 + (i + 1) * QTR })
    );
    const st = deriveInsights(signals, FEE);
    const gi = byKey(st.insights, 'gate-enforcement');
    assert.ok(gi);
    assert.equal(gi.severity, 'info');
  });
});

describe('الثقة المعايرة — measuredConfidence', () => {
  it('تعيد null قبل اكتمال العينة الدنيا — لا رقم بلا دليل', () => {
    const samples = Array.from({ length: 5 }, (_, i) => ({
      conf: 70,
      pnlPct: i % 2 === 0 ? 0.5 : -0.75,
      exitTime: T0 + i * QTR,
    }));
    assert.equal(measuredConfidence(samples, 78, FEE), null);
  });

  it('تنكمش نحو المعدل الأساسي: دلو خاسر بالكامل يعيد ثقة منخفضة', () => {
    // 20 إشارة محسومة: 12 خاسرة بثقة 78 (دلو 70–80) و8 رابحة بثقة 55
    // الأساس 8/20=0.4 -> p = (0+12*0.4)/(12+12) = 0.2 -> confAdj = 20
    const samples = [
      ...Array.from({ length: 12 }, (_, i) => ({ conf: 78, pnlPct: -0.75, exitTime: T0 + i * QTR })),
      ...Array.from({ length: 8 }, (_, i) => ({
        conf: 55,
        pnlPct: 0.9,
        exitTime: T0 + (50 + i) * QTR,
      })),
    ];
    assert.equal(measuredConfidence(samples, 78, FEE), 20);
  });
});

describe('النقاء والتسميات', () => {
  it('deriveInsights دالة نقية: نفس المدخلات تعطي نفس المخرجات', () => {
    const signals = [
      ...Array.from({ length: 12 }, () => win({ pnlPct: 0.5 })),
      ...Array.from({ length: 18 }, () => loss({ pnlPct: -0.75 })),
    ];
    const a = deriveInsights(signals, FEE);
    const b = deriveInsights(signals, FEE);
    assert.deepEqual(a, b);
  });

  it('الملخص جملة عربية تحتوي الدقة عند وجود محسومين', () => {
    const signals = [
      ...Array.from({ length: 12 }, () => win({ pnlPct: 0.5 })),
      ...Array.from({ length: 18 }, () => loss({ pnlPct: -0.75 })),
    ];
    const st = deriveInsights(signals, FEE);
    assert.ok(st.summary.includes('الدقة'));
    assert.ok(st.summary.includes('40.0%'));
  });

  it('تسميات الشدة والمجال عربية كاملة', () => {
    assert.equal(severityAr('critical'), 'حرجة');
    assert.equal(severityAr('warn'), 'تحذير');
    assert.equal(severityAr('good'), 'إيجابي');
    assert.equal(severityAr('info'), 'معلومة');
    assert.equal(areaAr('economics'), 'اقتصاديات الرسوم');
    assert.equal(areaAr('calibration'), 'معايرة الثقة');
    assert.equal(areaAr('coin'), 'جدوى العملة');
    assert.equal(areaAr('gate'), 'بوابة التوقع');
  });

  it('ذاكرة فارغة تعطي حالة بلا انهيار', () => {
    const st = deriveInsights([], FEE);
    assert.equal(st.insights.length, 1); // استنتاج البوابة فقط (بلا عينة)
    assert.equal(st.insights[0].key, 'gate-enforcement');
    assert.ok(st.summary.length > 10);
  });
});
