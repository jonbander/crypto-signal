// اختبارات الإصلاحات: كل اختبار يفشل على الكود القديم وينجح على الجديد
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPaper, reconcilePaper, type PaperState } from '../lib/paper';
import { evaluateSignalFromCandles, netPnlStats, FEE_PCT, type MemSignal } from '../lib/memory';
import type { StrategyCoinView, StrategyFlipView } from '../components/types';

const BAR = 14_400_000;
const T0 = 1_733_011_200_000;
const approx = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;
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

describe('P0-1 صيغة الشورت', () => {
  it('هبوط 30% = ربح 30% (لا 42.9%)، وصعود 30% = خسارة 30% (لا 23.1%)', () => {
    const win = reconcilePaper(createPaper(T0), [coinView('XUSDT', [flip(T0 + BAR, 'SHORT', 100), flip(T0 + 2 * BAR, 'FLAT', 70)])], T0 + 3 * BAR);
    assert.ok(approx(win.state.trades[0].grossPct, 30));
    const loss = reconcilePaper(createPaper(T0), [coinView('XUSDT', [flip(T0 + BAR, 'SHORT', 100), flip(T0 + 2 * BAR, 'FLAT', 130)])], T0 + 3 * BAR);
    assert.ok(approx(loss.state.trades[0].grossPct, -30));
  });
  it('الشراء لم يتغير', () => {
    const r = reconcilePaper(createPaper(T0), [coinView('XUSDT', [flip(T0 + BAR, 'LONG', 100), flip(T0 + 2 * BAR, 'FLAT', 130)])], T0 + 3 * BAR);
    assert.ok(approx(r.state.trades[0].grossPct, 30));
  });
});

describe('P0-2 حماية التراجع بسعر السوق', () => {
  it('خسارة غير محققة 40% على مركز مفتوح تفعّل الحماية (كانت عمياء)', () => {
    const prev: PaperState = {
      ...createPaper(T0),
      balance: 5000,
      positions: [{ symbol: 'AAAUSDT', side: 'LONG', entryT: T0 - BAR, entryPrice: 100, alloc: 5000 }],
      equityPeak: 10000,
      lastFlipT: { AAAUSDT: T0, BBBUSDT: T0 },
    };
    const aaa = coinView('AAAUSDT', [flip(T0, 'LONG', 100)], { price: 60 }); // السعر الحالي 60
    const bbb = coinView('BBBUSDT', [flip(T0, 'FLAT', 50), flip(T0 + BAR, 'LONG', 50)]);
    const { state, events } = reconcilePaper(prev, [aaa, bbb], T0 + 2 * BAR);
    assert.equal(state.halted, true);
    assert.equal(state.positions.some((p) => p.symbol === 'BBBUSDT'), false);
    assert.ok(events.some((e) => e.kind === 'block' && e.text.includes('حماية التراجع')));
  });
});

describe('P0-3 حجم المركز من إجمالي الحساب', () => {
  const flipsOf = (s: string) => coinView(s, [flip(T0 + BAR, 'LONG', 100)]);
  it('ثلاثة مراكز متزامنة: كل واحد 10% من 10000 (كان 1000/900/810)', () => {
    const r = reconcilePaper(createPaper(T0), ['AUSDT', 'BUSDT', 'CUSDT'].map(flipsOf), T0 + 2 * BAR);
    for (const p of r.state.positions) assert.ok(approx(p.alloc, 1000), `${p.symbol}=${p.alloc}`);
  });
  it('الحجم لا يتغير بترتيب العملات في المصفوفة', () => {
    const a = reconcilePaper(createPaper(T0), ['AUSDT', 'BUSDT', 'CUSDT'].map(flipsOf), T0 + 2 * BAR).state;
    const b = reconcilePaper(createPaper(T0), ['CUSDT', 'AUSDT', 'BUSDT'].map(flipsOf), T0 + 2 * BAR).state;
    const m = (s: PaperState) => Object.fromEntries(s.positions.map((p) => [p.symbol, p.alloc]));
    assert.deepEqual(m(a), m(b));
  });
});

describe('P1 إعادة البناء بترتيب زمني عبر العملات', () => {
  it('خسارة محققة سابقة زمنياً تحجب دخولاً لاحقاً حتى لو جاءت عملته أولاً في المصفوفة', () => {
    const prev: PaperState = {
      ...createPaper(T0),
      balance: 1500,
      positions: [{ symbol: 'AAAUSDT', side: 'LONG', entryT: T0 - BAR, entryPrice: 100, alloc: 8500 }],
      equityPeak: 10000,
      lastFlipT: { AAAUSDT: T0, BBBUSDT: T0 },
    };
    const aaa = coinView('AAAUSDT', [flip(T0, 'LONG', 100), flip(T0 + BAR, 'FLAT', 80)]); // إغلاق بخسارة 20% عند T0+BAR
    const bbb = coinView('BBBUSDT', [flip(T0, 'FLAT', 50), flip(T0 + 2 * BAR, 'LONG', 50)]); // دخول لاحق
    const { state } = reconcilePaper(prev, [bbb, aaa], T0 + 20 * BAR); // bbb أولاً في المصفوفة
    assert.equal(state.halted, true);
    assert.equal(state.positions.some((p) => p.symbol === 'BBBUSDT'), false);
  });
});

describe('P0-4 أفق التقييم 8 شموع', () => {
  const T = 1_000_000_000_000;
  const M15 = 900_000;
  const sig = { id: 'x', symbol: 'BTCUSDT', action: 'BUY', time: T, entry: 100, target: 101.5, stop: 98.5, conf: 60, status: 'open', reason: '', factors: {} } as unknown as MemSignal;
  const candles = (n: number) => [
    { t: T, o: 100, h: 100, l: 100, c: 100, v: 1 },
    ...Array.from({ length: n }, (_, i) => ({ t: T + (i + 1) * M15, o: 100, h: 100.2, l: 99.8, c: 100.1, v: 1 })),
  ];
  it('7 شموع بعد الإشارة: تبقى مفتوحة', () => assert.equal(evaluateSignalFromCandles(sig, candles(7)).status, 'open'));
  it('8 شموع: تُحسم عند إغلاق الثامنة', () => {
    const r = evaluateSignalFromCandles(sig, candles(8));
    assert.notEqual(r.status, 'open');
    assert.equal(r.exitTime, T + 8 * M15);
  });
});

describe('P0-5 الرسوم في إحصاءات الإشارات', () => {
  it('توقع وصافي معامل الربح بعد 0.20%', () => {
    const r = netPnlStats([1, -0.5, 0.3]);
    assert.ok(approx(r.expectancyNet!, (1 + -0.5 + 0.3) / 3 - FEE_PCT, 1e-3));
    assert.ok(r.profitFactorNet! < 1.5 / 0.5); // أقل من المعامل الإجمالي
  });
  it('إشارة رابحة بـ +0.15% تصبح خاسرة بعد الرسوم', () => {
    const r = netPnlStats([0.15]);
    assert.ok(r.expectancyNet! < 0);
  });
  it('قائمة فارغة: لا NaN', () => assert.deepEqual(netPnlStats([]), { profitFactorNet: null, expectancyNet: null }));
});

describe('مرشح مسافة الهدف (اختياري)', () => {
  const script = `
    import { computeAll } from './lib/indicators';
    import { decideAt } from './lib/engine';
    let p = 100; const cs = [];
    for (let i = 0; i < 300; i++) { p *= 1 + 0.002 + Math.sin(i / 3) * 0.003; cs.push({ t: i * 900000, o: p, h: p * 1.003, l: p * 0.997, c: p, v: 1 }); }
    const d = decideAt(computeAll(cs), cs.length - 10); // شمعة تعطي شراءً بهدف ~0.98%
    console.log(JSON.stringify({ action: d.action, reasons: d.reasons }));
  `;
  const run = (env: Record<string, string>) =>
    JSON.parse(execFileSync('tsx', ['-e', script], { env: { ...process.env, ...env }, cwd: process.cwd() }).toString().trim().split(String.fromCharCode(10)).pop()!);
  it('معطل افتراضياً أو الحد أدنى من الهدف: يبقى الشراء؛ حد أعلى من الهدف: انتظار مع سبب', () => {
    assert.equal(run({ MIN_TARGET_PCT: '0' }).action, 'BUY');
    assert.equal(run({ MIN_TARGET_PCT: '0.5' }).action, 'BUY'); // الهدف ~0.98% > 0.5%
    const on = run({ MIN_TARGET_PCT: '5' }); // الهدف ~0.98% < 5%
    assert.equal(on.action, 'WAIT');
    assert.ok(on.reasons.some((r: string) => r.includes('الرسوم')));
  });
});
