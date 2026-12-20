// اختبارات بوابة التوقع الصافي — meta-labeling والتنفيذ الشرطي
// كل اختبار يفشل على الكود القديم وينجح على الجديد
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calibrateEv,
  walkForwardGate,
  bucketIdxOf,
  GATE_MIN_RESOLVED,
  GATE_ALPHA,
  type GateSample,
} from '../lib/gate';
import { coinAdmission, createPaper, reconcilePaper, type PaperState, type PaperTrade } from '../lib/paper';
import type { StrategyCoinView, StrategyFlipView } from '../components/types';

const BAR = 14_400_000;
const T0 = 1_733_011_200_000;
const HOUR = 3_600_000;
const approx = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) < eps;
const flip = (effT: number, side: 'LONG' | 'SHORT' | 'FLAT', price: number): StrategyFlipView => ({ effT, side, price });

function coinView(symbol: string, flips: StrategyFlipView[], over: Partial<StrategyCoinView> = {}): StrategyCoinView {
  const last = flips.length > 0 ? flips[flips.length - 1] : null;
  return {
    symbol, nameAr: symbol.replace('USDT', ''), decimals: 4,
    price: last?.price ?? 100, entryRef: last?.price ?? 100, flips,
    side: last?.side ?? 'FLAT', sinceT: last?.effT ?? null, barsHeld: 1, newSignal: false,
    emaFast: 101, emaSlow: 100, gapPct: 1, atrPct: 2, atrMedianPct: 2, volActive: true,
    lastBarT: T0 + 30 * BAR, note: '', ready: true, ...over,
  } as StrategyCoinView;
}

const paperTrade = (symbol: string, netPct: number, exitT: number): PaperTrade => ({
  symbol,
  side: 'LONG',
  entryT: exitT - BAR,
  entryPrice: 100,
  exitT,
  exitPrice: 100 * (1 + netPct / 100),
  grossPct: netPct + 0.2,
  netPct,
  bars: 1,
  win: netPct > 0,
  pnlUsd: -netPct, // غير مستخدم في بوابة القبول
});

describe('دلاء الثقة', () => {
  it('الحدود تحصر القيم في الدلو الصحيح', () => {
    assert.equal(bucketIdxOf(35), 0);
    assert.equal(bucketIdxOf(45), 1);
    assert.equal(bucketIdxOf(50), 2);
    assert.equal(bucketIdxOf(59.9), 2);
    assert.equal(bucketIdxOf(60), 3);
    assert.equal(bucketIdxOf(85), 5);
    assert.equal(bucketIdxOf(100), 6);
  });
});

describe('معايرة empirical-Bayes (calibrateEv)', () => {
  const fee = 0.2;
  it('الدلو الفارغ يعود للمعدل الأساسي كلياً — لا ادعاء كمال من إشارتين', () => {
    const samples: GateSample[] = Array.from({ length: 40 }, (_, i) => ({
      conf: 55,
      pnlPct: i % 4 === 0 ? 1 : -0.5, // 25% نجاح عيني
      exitTime: T0 + i * HOUR,
    }));
    const est = calibrateEv(samples, 85, fee); // دلو 80-90 فارغ كلياً
    const base = 0.25;
    assert.ok(approx(est.p, base, 1e-9), `p=${est.p} يجب أن يساوي المعدل الأساسي ${base}`);
    assert.equal(est.nBucket, 0);
  });
  it('الدلو الكبير يكاد لا يُنكمش', () => {
    const samples: GateSample[] = Array.from({ length: 200 }, (_, i) => ({
      conf: 65,
      pnlPct: i % 4 === 0 ? -0.5 : 1, // 75% نجاح
      exitTime: T0 + i * HOUR,
    }));
    const est = calibrateEv(samples, 65, fee);
    const expected = (150 + GATE_ALPHA * 0.75) / (200 + GATE_ALPHA);
    assert.ok(approx(est.p, expected, 1e-9));
    assert.ok(est.p > 0.7);
  });
  it('المعادلة الاقتصادية: EV = p·رابح − (1−p)·خاسر − رسم', () => {
    const samples: GateSample[] = Array.from({ length: 30 }, (_, i) => ({
      conf: 85,
      pnlPct: i < 24 ? 1 : -0.5, // 24 رابح / 6 خاسر
      exitTime: T0 + i * HOUR,
    }));
    const est = calibrateEv(samples, 85, fee);
    assert.ok(approx(est.ev, 0.8 * 1 - 0.2 * 0.5 - 0.2, 1e-9), `ev=${est.ev}`);
    assert.equal(est.verdict, 'pass');
  });
  it('قبل اكتمال العينة الدنيا الحكم مفتوح بلا استثناء', () => {
    const samples: GateSample[] = Array.from({ length: GATE_MIN_RESOLVED - 1 }, (_, i) => ({
      conf: 90,
      pnlPct: 1,
      exitTime: T0 + i * HOUR,
    }));
    const est = calibrateEv(samples, 90, fee);
    assert.equal(est.ready, false);
    assert.equal(est.verdict, 'open');
  });
  it('بوابة العينة الكاملة تحجب التوقع السالب', () => {
    const samples: GateSample[] = Array.from({ length: 40 }, (_, i) => ({
      conf: 55,
      pnlPct: i % 4 === 0 ? 1 : -0.5, // 25% نجاح — EV سالب واضح
      exitTime: T0 + i * HOUR,
    }));
    const est = calibrateEv(samples, 55, fee);
    assert.ok(est.ev < 0);
    assert.equal(est.verdict, 'block');
  });
});

describe('التقييم التاريخي walk-forward (بلا تسريب مستقبلي)', () => {
  const fee = 0.2;
  it('أول العينة بلا حكم، والقيم اللاحقة تحكم من المحسوم قبلها فقط', () => {
    const samples: GateSample[] = Array.from({ length: 40 }, (_, i) => ({
      conf: 55,
      pnlPct: i % 4 === 0 ? 1 : -0.5,
      exitTime: T0 + i * HOUR,
    }));
    const rep = walkForwardGate(samples, fee);
    assert.equal(rep.resolved, 40);
    assert.equal(rep.open, GATE_MIN_RESOLVED);
    assert.equal(rep.passed.n + rep.blocked.n, 40 - GATE_MIN_RESOLVED);
    // 25% نجاح → الكل محجوب
    assert.equal(rep.blocked.n, 20);
    assert.equal(rep.passed.n, 0);
    // المحجوبون: 5 رابحين (صافي +0.8) و15 خاسراً (صافي −0.7)
    const bAvg = rep.blocked.netAvg;
    assert.ok(bAvg !== null);
    assert.ok(approx(bAvg, (5 * 0.8 + 15 * -0.7) / 20, 1e-9));
  });
  it('إشارة عالية الثقة تُحجب عندما يكون تاريخ دلوها سيئاً — والعكس يمر', () => {
    // تاريخ سيئ لدلو 80-90: كل الإشارات المحسومة خاسرة عند ثقة 85
    const samples: GateSample[] = [
      ...Array.from({ length: GATE_MIN_RESOLVED + 5 }, (_, i) => ({
        conf: 85,
        pnlPct: -0.5,
        exitTime: T0 + i * HOUR,
      })),
      { conf: 85, pnlPct: 3, exitTime: T0 + 100 * HOUR }, // ستُحكم بالتاريخ السيئ
    ];
    const rep = walkForwardGate(samples, fee);
    assert.equal(rep.resolved, 26);
    assert.equal(rep.open, GATE_MIN_RESOLVED);
    // المحسوم بعد اكتمال العينة: 5 خسائر قديمة + الإشارة الأخيرة المحكومة بتاريخها السيئ
    assert.equal(rep.blocked.n, 6);
    assert.equal(rep.passed.n, 0);
    // وللتاريخ الحي: تقرير تسجيل الإشارة الأخيرة كان سيحجب
    const prior = samples.slice(0, samples.length - 1);
    const est = calibrateEv(prior, 85, fee);
    assert.equal(est.verdict, 'block');
    assert.ok(est.ev < 0);
  });
  it('دلو متفوق فعلاً يمر عبر البوابة بتوقع موجب', () => {
    const samples: GateSample[] = Array.from({ length: GATE_MIN_RESOLVED + 5 }, (_, i) => ({
      conf: 85,
      pnlPct: i % 4 === 0 ? -0.5 : 1, // 75% نجاح
      exitTime: T0 + i * HOUR,
    }));
    const rep = walkForwardGate(samples, fee);
    assert.equal(rep.passed.n, 5);
    assert.equal(rep.blocked.n, 0);
    assert.ok((rep.passed.netAvg ?? 0) > 0);
  });
  it('التعادل في لحظة الحسم لا يسرّب المستقبل', () => {
    const sameT = T0 + 50 * HOUR;
    const samples: GateSample[] = [
      ...Array.from({ length: GATE_MIN_RESOLVED }, (_, i) => ({
        conf: 65,
        pnlPct: -0.5,
        exitTime: T0 + i * HOUR,
      })),
      { conf: 65, pnlPct: 1, exitTime: sameT }, // تعادل زمني مع عينات أخرى
      { conf: 65, pnlPct: 1, exitTime: sameT },
    ];
    const rep = walkForwardGate(samples, fee);
    // العينتان المتعادلتان تُحكمان بالتاريخ قبلهما فقط، ولا تدخل كل منهما في عينتين الأخرى
    assert.equal(rep.blocked.n, 2);
    assert.equal(rep.passed.n, 0);
  });
});

describe('بوابة أدلة الورقي (coinAdmission)', () => {
  it('أدلة سالبة صافياً بعينة كافية تحجب العملة', () => {
    const trades = Array.from({ length: 5 }, (_, i) => paperTrade('XUSDT', -0.5, T0 + i * HOUR));
    const adm = coinAdmission(trades);
    assert.equal(adm.blocked, true);
    assert.equal(adm.trades, 5);
  });
  it('أربع صفقات سلبية لا تكفي للحكم (العينة الدنيا 5)', () => {
    const trades = Array.from({ length: 4 }, (_, i) => paperTrade('XUSDT', -0.5, T0 + i * HOUR));
    assert.equal(coinAdmission(trades).blocked, false);
  });
  it('أدلة موجبة أو PF فوق 1 لا تحجب', () => {
    const wins = Array.from({ length: 5 }, (_, i) => paperTrade('YUSDT', 0.4, T0 + i * HOUR));
    assert.equal(coinAdmission(wins).blocked, false);
    // أدلة مختلطة بإجمالي موجب (PF فوق 1) لا تحجب — الحجب للإجمالي السالب فقط
    const mixed = [
      ...Array.from({ length: 6 }, (_, i) => paperTrade('ZUSDT', 0.3, T0 + i * HOUR)),
      paperTrade('ZUSDT', -0.4, T0 + 6 * HOUR),
    ];
    const adm = coinAdmission(mixed);
    assert.equal(adm.blocked, false, `pf=${adm.pf} avg=${adm.avgNetPct}`);
  });
  it('reconcilePaper يحجب دخول العملة سيئة الأدلة ويفتح الجيدة', () => {
    const badTrades = Array.from({ length: 5 }, (_, i) =>
      paperTrade('BADUSDT', -0.5, T0 - 10 * 24 * HOUR + i * 24 * HOUR)
    );
    const prev: PaperState = {
      ...createPaper(T0),
      balance: 9970,
      equityPeak: 10000,
      trades: badTrades,
      lastFlipT: { BADUSDT: T0, GOODUSDT: T0 },
    };
    const bad = coinView('BADUSDT', [flip(T0, 'FLAT', 100), flip(T0 + BAR, 'LONG', 100)]);
    const good = coinView('GOODUSDT', [flip(T0, 'FLAT', 50), flip(T0 + BAR, 'LONG', 50)]);
    const { state, events } = reconcilePaper(prev, [bad, good], T0 + 2 * BAR);
    const badBlock = events.find((e) => e.symbol === 'BADUSDT' && e.text.includes('أدلة الورقي'));
    assert.ok(badBlock, 'يجب أن يظهر حدث حجب بالأدلة');
    assert.equal(state.positions.some((p) => p.symbol === 'BADUSDT'), false);
    assert.equal(state.positions.some((p) => p.symbol === 'GOODUSDT'), true);
  });
});
