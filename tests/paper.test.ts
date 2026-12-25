// اختبارات محرك التداول الورقي — انتقالات المراكز، الحمايات، والإحصاءات
// كلها دوال نقية على حالة مُصنّعة يدوياً — لا شبكة ولا localStorage

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPaper,
  parseImportedPaper,
  reconcilePaper,
  computeStats,
  groupStats,
  perCoinStats,
  equityPoints,
  AB_EXPERIMENT,
  PAPER_FEES_PCT,
  PAPER_START_BALANCE,
  PAPER_QUAL_MIN_TRADES,
  PAPER_QUAL_MIN_PF,
  PAPER_GATE_WEEKS,
  PROTECT_LOSS_STREAK,
  PROTECT_LOSS_STREAK_HOURS,
  PROTECT_REENTRY_COOLDOWN_HOURS,
  PROTECT_MAX_DRAWDOWN_PCT,
  PROTECT_RESUME_DRAWDOWN_PCT,
  type PaperState,
  type PaperTrade,
} from '../lib/paper';
import type { StrategyCoinView, StrategyFlipView } from '../components/types';

const BAR = 14_400_000; // شمعة 4 ساعات
const T0 = 1_733_011_200_000; // 2024-12-01 00:00 UTC — لحظة بدء الحساب في الاختبارات
const HOUR = 3_600_000;

const flip = (effT: number, side: 'LONG' | 'SHORT' | 'FLAT', price: number): StrategyFlipView => ({
  effT,
  side,
  price,
});

/** عملة اختبارية: تقلب عند الوسيط → حجم افتراضي 10% من الرصيد */
function coinView(symbol: string, flips: StrategyFlipView[], over: Partial<StrategyCoinView> = {}): StrategyCoinView {
  const last = flips.length > 0 ? flips[flips.length - 1] : null;
  return {
    symbol,
    nameAr: symbol.replace('USDT', ''),
    decimals: 4,
    price: last?.price ?? 100,
    entryRef: last?.price ?? 100,
    flips,
    side: last?.side ?? 'FLAT',
    sinceT: last?.effT ?? null,
    barsHeld: 1,
    newSignal: false,
    emaFast: 101,
    emaSlow: 100,
    gapPct: 1,
    atrPct: 2,
    atrMedianPct: 2,
    volActive: true,
    lastBarT: T0 + 30 * BAR,
    note: '',
    ready: true,
    ...over,
  };
}

/** حالة سابقة مُصنّعة — لاختبار الحمايات بلا إعادة بناء من flips */
function prevState(over: Partial<PaperState> = {}): PaperState {
  return {
    version: 1,
    startAt: T0,
    balance: PAPER_START_BALANCE,
    positions: [],
    trades: [],
    lastFlipT: {},
    updatedAt: T0,
    ...over,
  };
}

const trade = (over: Partial<PaperTrade> = {}): PaperTrade => ({
  symbol: 'TESTUSDT',
  side: 'LONG',
  entryT: T0,
  entryPrice: 100,
  exitT: T0 + BAR,
  exitPrice: 100,
  grossPct: 0,
  netPct: 0,
  bars: 1,
  win: false,
  pnlUsd: 0,
  ...over,
});

/** مقارنة عائمة صارمة بحد تسامح 1e-9 — تتفادى شوائب الفواصل العائمة */
const approx = (a: number, b: number) => Math.abs(a - b) < 1e-9;

describe('انتقالات المراكز الأساسية', () => {
  it('بلا صفقات رجعية: flips قبل بدء الحساب تُتجاهل تماماً', () => {
    const prev = createPaper(T0);
    const c = coinView('TESTUSDT', [flip(T0 - 2 * BAR, 'LONG', 90), flip(T0 - BAR, 'SHORT', 95)]);
    const { state, events } = reconcilePaper(prev, [c], T0 + HOUR);
    assert.equal(state.positions.length, 0);
    assert.equal(state.trades.length, 0);
    assert.equal(events.length, 0);
    // آخر نقطة قبل البدء تُسجل كخط أساس
    assert.equal(state.lastFlipT['TESTUSDT'], T0 - BAR);
  });

  it('أول flip LONG بعد البدء: فتح شراء بحجم 10% وتخفيض الرصيد', () => {
    const prev = createPaper(T0);
    const c = coinView('TESTUSDT', [flip(T0 + BAR, 'LONG', 100)]);
    const { state, events } = reconcilePaper(prev, [c], T0 + 2 * BAR);
    assert.equal(events.some((e) => e.kind === 'open'), true);
    assert.equal(state.positions.length, 1);
    const pos = state.positions[0];
    assert.equal(pos.side, 'LONG');
    assert.equal(pos.entryPrice, 100);
    assert.equal(pos.entryT, T0 + BAR);
    assert.equal(pos.alloc, PAPER_START_BALANCE * 0.1);
    assert.equal(state.balance, PAPER_START_BALANCE - PAPER_START_BALANCE * 0.1);
  });

  it('flip SHORT أثناء LONG: إغلاق بسعر الـflip (بعد التكلفة) — وإعادة الدخول محجوبة بالتهدئة', () => {
    const prev = createPaper(T0);
    const c = coinView('TESTUSDT', [flip(T0 + BAR, 'LONG', 100), flip(T0 + 2 * BAR, 'SHORT', 110)]);
    const { state, events } = reconcilePaper(prev, [c], T0 + 3 * BAR);
    assert.equal(state.trades.length, 1);
    const tr = state.trades[0];
    // إجمالي (110/100-1)=10% · صافي 10% - 0.2% تكلفة
    assert.ok(approx(tr.grossPct, 10));
    assert.ok(approx(tr.netPct, 10 - PAPER_FEES_PCT));
    assert.equal(tr.win, true);
    assert.ok(approx(tr.pnlUsd, (PAPER_START_BALANCE * 0.1 * (10 - PAPER_FEES_PCT)) / 100));
    // الرصيد = رأس المال المرتجع + الربح
    assert.ok(approx(state.balance, PAPER_START_BALANCE + tr.pnlUsd));
    // الحماية المقصودة: تهدئة 8 ساعات تحجب إعادة الدخول لحظة الإغلاق نفسها
    assert.equal(state.positions.length, 0);
    assert.ok(events.some((e) => e.kind === 'block' && e.text.includes('تهدئة')));
  });

  it('إعادة الدخول العكسية بعد flip لاحق انقضت عنده التهدئة (FLAT ثم SHORT بعد 9 ساعات)', () => {
    const prev = createPaper(T0);
    const c = coinView('TESTUSDT', [
      flip(T0 + BAR, 'LONG', 100), // فتح شراء
      flip(T0 + 2 * BAR, 'FLAT', 105), // إغلاق — تهدئة تبدأ من هنا
      flip(T0 + 2 * BAR + 9 * HOUR, 'SHORT', 108), // دخول بيعي بعد انقضاء التهدئة
    ]);
    const { state } = reconcilePaper(prev, [c], T0 + 4 * BAR);
    assert.equal(state.trades.length, 1);
    assert.equal(state.positions.length, 1);
    assert.equal(state.positions[0].side, 'SHORT');
    assert.equal(state.positions[0].entryPrice, 108);
  });

  it('flip FLAT أثناء مركز: إغلاق فقط', () => {
    const prev = createPaper(T0);
    const c = coinView('TESTUSDT', [flip(T0 + BAR, 'LONG', 100), flip(T0 + 2 * BAR, 'FLAT', 105)]);
    const { state } = reconcilePaper(prev, [c], T0 + 3 * BAR);
    assert.equal(state.positions.length, 0);
    assert.equal(state.trades.length, 1);
    assert.ok(approx(state.trades[0].netPct, 5 - PAPER_FEES_PCT));
  });

  it('بيع رابح: صافي موجب رغم التكلفة (سعر أدنى من الدخول)', () => {
    const prev = createPaper(T0);
    const c = coinView('TESTUSDT', [flip(T0 + BAR, 'SHORT', 100), flip(T0 + 2 * BAR, 'FLAT', 90)]);
    const { state } = reconcilePaper(prev, [c], T0 + 3 * BAR);
    const tr = state.trades[0];
    assert.equal(tr.win, true);
    assert.ok(approx(tr.grossPct, ((100 - 90) / 100) * 100)); // شورت: (دخول - خروج) / دخول = 10%
    assert.ok(approx(tr.netPct, tr.grossPct - PAPER_FEES_PCT));
    assert.equal(tr.pnlUsd > 0, true);
  });
});

describe('حماية أقصى تراجع (MaxDrawdown)', () => {
  // خسارة قديمة بما يكفي لعبور تهدئة إعادة الدخول — فلا تختلط الحمايتان في هذا الاختبار
  const ddTrade = (symbol: string): PaperTrade =>
    trade({ symbol, win: false, pnlUsd: -1600, exitT: T0 - 10 * HOUR });

  it('هبوط ≥ 15% عن القمة: تعليق المراكز الجديدة مع event صريح', () => {
    const prev = prevState({
      balance: 8399, // تراجع ~16% من قمة 10000
      equityPeak: 10000,
      trades: [ddTrade('TESTUSDT')],
    });
    const c = coinView('TESTUSDT', [flip(T0 + BAR, 'LONG', 100)]);
    const { state, events } = reconcilePaper(prev, [c], T0 + 2 * BAR);
    assert.equal(state.positions.length, 0);
    assert.equal(state.halted, true);
    const block = events.find((e) => e.kind === 'block');
    assert.ok(block);
    assert.ok(block.text.includes('حماية التراجع'));
  });

  it('معلّق + تعافٍ دون 10%: استئناف تلقائي وفتح المركز', () => {
    const prev = prevState({
      balance: 9100, // تراجع 9% من قمة 10000
      equityPeak: 10000,
      halted: true,
      trades: [ddTrade('TESTUSDT')],
    });
    const c = coinView('TESTUSDT', [flip(T0 + BAR, 'LONG', 100)]);
    const { state, events } = reconcilePaper(prev, [c], T0 + 2 * BAR);
    assert.equal(state.halted, false);
    assert.equal(state.positions.length, 1);
    assert.ok(events.some((e) => e.kind === 'block' && e.text.includes('استئناف')));
  });

  it('الحدان الثابتان متسقان: عتبة التعليق أعلى من عتبة الاستئناف (هستيريس)', () => {
    assert.ok(PROTECT_MAX_DRAWDOWN_PCT > PROTECT_RESUME_DRAWDOWN_PCT);
  });
});

describe('حارس الخسائر المتتالية + تهدئة إعادة الدخول', () => {
  // خسارتان متتاليتان على العملة نفسها، آخرهما قبل 25 ساعة (داخل نافذة 24 ساعة؟ لا —
  // خارجها؟ يعتمد على لحظة الدخول الجديد في كل اختبار)
  const twoLosses: PaperTrade[] = [
    trade({ symbol: 'XRPUSDT', win: false, exitT: T0 - 26 * HOUR }),
    trade({ symbol: 'XRPUSDT', win: false, exitT: T0 - 25 * HOUR }),
  ];

  it(`${PROTECT_LOSS_STREAK} خسائر متتالية خلال ${PROTECT_LOSS_STREAK_HOURS} ساعة: حجب الدخول`, () => {
    const prev = prevState({ trades: twoLosses, balance: PAPER_START_BALANCE });
    const c = coinView('XRPUSDT', [flip(T0 + BAR, 'LONG', 100)]);
    // الدخول بعد 4 ساعات + 24 ساعة = آخر خسارة قبل 29 ساعة؟ — لا: نستخدم دخولاً قبل انقضاء النافذة
    const earlyFlipT = T0 - 25 * HOUR + (PROTECT_LOSS_STREAK_HOURS - 1) * HOUR; // آخر خسارة قبل ساعة واحدة
    const c2 = coinView('XRPUSDT', [flip(earlyFlipT, 'LONG', 100)]);
    const { state } = reconcilePaper(prev, [c2], earlyFlipT + HOUR);
    assert.equal(state.positions.length, 0); // داخل نافذة التعطيل
  });

  it('انقضاء نافذة التعطيل: يُسمح بالدخول مجدداً', () => {
    const prev = prevState({ trades: twoLosses, balance: PAPER_START_BALANCE });
    const c = coinView('XRPUSDT', [flip(T0 + BAR, 'LONG', 100)]);
    // آخر خسارة قبل 29 ساعة (> 24 ساعة التعطيل) وتهدئة الإغلاق انقضت أيضاً (> 8 ساعات)
    const { state } = reconcilePaper(prev, [c], T0 + 2 * BAR);
    assert.equal(state.positions.length, 1);
  });

  it('فوز يقطع السلسلة: لا حجب رغم خسارتين سابقتين', () => {
    const prev = prevState({
      // الفوز الأخير قبل 9 ساعات — قطع السلسلة وعبر تهدئة الإغلاق معاً
      trades: [...twoLosses, trade({ symbol: 'XRPUSDT', win: true, exitT: T0 - 9 * HOUR })],
      balance: PAPER_START_BALANCE,
    });
    const c = coinView('XRPUSDT', [flip(T0 + BAR, 'LONG', 100)]);
    const { state } = reconcilePaper(prev, [c], T0 + 2 * BAR);
    assert.equal(state.positions.length, 1);
  });

  it(`تهدئة إعادة الدخول: حجب خلال ${PROTECT_REENTRY_COOLDOWN_HOURS} ساعة بعد الإغلاق حتى بعد فوز`, () => {
    const prev = prevState({
      trades: [trade({ symbol: 'ADAUSDT', win: true, exitT: T0 - HOUR })],
      balance: PAPER_START_BALANCE,
    });
    const c = coinView('ADAUSDT', [flip(T0 + BAR, 'LONG', 100)]);
    const { state } = reconcilePaper(prev, [c], T0 + 2 * BAR);
    assert.equal(state.positions.length, 0);
  });
});

describe('حجم المركز بتوازن التقلب', () => {
  it('تقلب مضاعف عن الوسيط: حجم أصغر (الهدف × الوسيط/الحالي)', () => {
    const prev = createPaper(T0);
    const c = coinView('TESTUSDT', [flip(T0 + BAR, 'LONG', 100)], { atrPct: 4, atrMedianPct: 2 });
    const { state } = reconcilePaper(prev, [c], T0 + 2 * BAR);
    // 10% × (2/4) = 5%
    assert.equal(state.positions[0].alloc, PAPER_START_BALANCE * 0.05);
  });

  it('تقلب هادئ: يُسمح بالحجم الأقصى 10% فقط (سقف)', () => {
    const prev = createPaper(T0);
    const c = coinView('TESTUSDT', [flip(T0 + BAR, 'LONG', 100)], { atrPct: 1, atrMedianPct: 2 });
    const { state } = reconcilePaper(prev, [c], T0 + 2 * BAR);
    assert.equal(state.positions[0].alloc, PAPER_START_BALANCE * 0.1);
  });

  it('تقلب شديد جداً: حد أدنى 4% لا يهبط دونها', () => {
    const prev = createPaper(T0);
    const c = coinView('TESTUSDT', [flip(T0 + BAR, 'LONG', 100)], { atrPct: 100, atrMedianPct: 2 });
    const { state } = reconcilePaper(prev, [c], T0 + 2 * BAR);
    assert.equal(state.positions[0].alloc, PAPER_START_BALANCE * 0.04);
  });

  it('قياس تقلب غير صالح (NaN): الحجم الافتراضي بدل الانهيار', () => {
    const prev = createPaper(T0);
    const c = coinView('TESTUSDT', [flip(T0 + BAR, 'LONG', 100)], {
      atrPct: Number.NaN,
      atrMedianPct: Number.NaN,
    });
    const { state } = reconcilePaper(prev, [c], T0 + 2 * BAR);
    assert.equal(state.positions[0].alloc, PAPER_START_BALANCE * 0.1);
  });
});

describe('parseImportedPaper — صحة ملف الحالة', () => {
  it('JSON تالف → null (لا انهيار)', () => {
    assert.equal(parseImportedPaper('{not json'), null);
  });

  it('حقول ناقصة → null', () => {
    assert.equal(parseImportedPaper(JSON.stringify({ version: 1, balance: 100 })), null);
  });

  it('حالة سليمة تُقبل كما هي', () => {
    const s = prevState();
    const parsed = parseImportedPaper(JSON.stringify(s));
    assert.ok(parsed);
    assert.equal(parsed.balance, PAPER_START_BALANCE);
  });
});

describe('الإحصاءات والأهلية', () => {
  it('computeStats: دقة وعامل ربح صحيحان', () => {
    const st = computeStats([
      trade({ win: true, netPct: 1 }),
      trade({ win: false, netPct: -1 }),
      trade({ win: true, netPct: 2 }),
    ]);
    assert.equal(st.trades, 3);
    assert.equal(st.wins, 2);
    assert.ok(Math.abs((st.winRatePct ?? 0) - 200 / 3) < 1e-9);
    assert.equal(st.pf, 3);
    assert.ok(Math.abs((st.avgNetPct ?? 0) - 2 / 3) < 1e-9);
  });

  it('بلا صفقات: إحصاءات فارغة آمنة (لا NaN)', () => {
    const st = computeStats([]);
    assert.equal(st.trades, 0);
    assert.equal(st.winRatePct, null);
    assert.equal(st.pf, null);
  });

  it(`الأهلية: ${PAPER_QUAL_MIN_TRADES}+ صفقة، توقع صافٍ موجب، ومعامل ربح ≥ ${PAPER_QUAL_MIN_PF} (لا نسبة نجاح)`, () => {
    // 30 صفقة: 10 رابحة بـ +3% و20 خاسرة بـ -1% → نسبة نجاح 33% فقط لكن PF = 1.5 وتوقع +0.33%
    const good = [
      ...Array.from({ length: 10 }, () => trade({ symbol: 'AAAUSDT', win: true, netPct: 3 })),
      ...Array.from({ length: 20 }, () => trade({ symbol: 'AAAUSDT', win: false, netPct: -1 })),
    ];
    const a = perCoinStats(good).find((x) => x.symbol === 'AAAUSDT')!;
    assert.equal(a.trades, 30);
    assert.equal(a.qualified, true); // نسبة النجاح 33% لا تمنع التأهيل لنموذج اتجاه

    // نسبة نجاح 100% لكن 5 صفقات فقط → غير مؤهلة (عينة صغيرة)
    const tiny = perCoinStats(Array.from({ length: 5 }, () => trade({ symbol: 'BBBUSDT', win: true, netPct: 1 })));
    assert.equal(tiny[0].qualified, false);

    // عينة كافية لكن معامل الربح دون الحد → غير مؤهلة
    const weak = perCoinStats([
      ...Array.from({ length: 15 }, () => trade({ symbol: 'CCCUSDT', win: true, netPct: 1 })),
      ...Array.from({ length: 15 }, () => trade({ symbol: 'CCCUSDT', win: false, netPct: -0.9 })),
    ]).find((x) => x.symbol === 'CCCUSDT')!;
    assert.equal(weak.qualified, false); // PF = 1.11 < 1.3
  });

  it('منحنى الرصيد: يبدأ من خط الأساس ويتراكم بترتيب الإغلاق', () => {
    const pts = equityPoints(T0, PAPER_START_BALANCE, [
      trade({ pnlUsd: -50, exitT: T0 + 2 * BAR }),
      trade({ pnlUsd: 120, exitT: T0 + BAR }),
    ]);
    assert.equal(pts.length, 3);
    assert.deepEqual(pts[0], { t: T0, v: PAPER_START_BALANCE });
    assert.deepEqual(pts[1], { t: T0 + BAR, v: PAPER_START_BALANCE + 120 });
    assert.deepEqual(pts[2], { t: T0 + 2 * BAR, v: PAPER_START_BALANCE + 70 });
  });

  it('بوابة الأسابيع المعتمدة = 12 (ممددة لتغطية تعدد المصادر)', () => {
    assert.equal(PAPER_GATE_WEEKS, 12);
  });
});

describe('تجربة أفق الرابح (A/B)', () => {
  it('التجربة مفعلة بثابت صريح', () => {
    assert.equal(AB_EXPERIMENT, true);
  });

  it('التوزيع التبادلي الصارم: أول مركز A وثاني مركز B', () => {
    const prev = createPaper(T0);
    const a = coinView('AAAUSDT', [flip(T0 + BAR, 'LONG', 100)]);
    const b = coinView('BBBUSDT', [flip(T0 + BAR, 'LONG', 100)]);
    const { state } = reconcilePaper(prev, [a, b], T0 + 2 * BAR);
    assert.equal(state.positions.length, 2);
    assert.equal(state.positions.find((p) => p.symbol === 'AAAUSDT')!.group, 'A');
    assert.equal(state.positions.find((p) => p.symbol === 'BBBUSDT')!.group, 'B');
  });

  it('مجموعة B: تغيير FLAT وهو رابح يعلّق الإغلاق مرة واحدة ويخرج عند التغيير التالي', () => {
    const prev = createPaper(T0);
    const filler = coinView('AAAUSDT', [flip(T0 + BAR, 'LONG', 100)]); // أول مركز → A
    const c = coinView('BBBUSDT', [
      flip(T0 + BAR, 'LONG', 100), // ثاني مركز → B
      flip(T0 + 2 * BAR, 'FLAT', 110), // رابح عند FLAT → تمديد (لا إغلاق)
      flip(T0 + 3 * BAR, 'FLAT', 105), // التغيير التالي → إغلاق نهائي
    ]);
    const { state, events } = reconcilePaper(prev, [filler, c], T0 + 4 * BAR);
    assert.equal(events.some((e) => e.kind === 'extend'), true);
    assert.equal(state.trades.length, 1);
    const tr = state.trades[0];
    assert.equal(tr.group, 'B');
    assert.equal(tr.extended, true);
    assert.ok(approx(tr.grossPct, 5)); // خرج عند 105 لا 110 — الأفق الأطول يعني سعراً لاحقاً
    assert.ok(approx(tr.netPct, 5 - PAPER_FEES_PCT));
    assert.equal(tr.bars, 2); // احتفظ شمعتين بدل واحدة — الأفق تضاعف
  });

  it('مجموعة B: الخاسر يخرج عند أول تغيير — الوقف لم يُمَس', () => {
    const prev = createPaper(T0);
    const filler = coinView('AAAUSDT', [flip(T0 + BAR, 'LONG', 100)]); // → A
    const c = coinView('BBBUSDT', [
      flip(T0 + BAR, 'LONG', 100), // → B
      flip(T0 + 2 * BAR, 'FLAT', 90), // خاسر عند FLAT → إغلاق فوري كالأساس
    ]);
    const { state, events } = reconcilePaper(prev, [filler, c], T0 + 3 * BAR);
    assert.equal(events.some((e) => e.kind === 'extend'), false);
    assert.equal(state.trades.length, 1);
    const tr = state.trades[0];
    assert.equal(tr.group, 'B');
    assert.ok(!('extended' in tr));
    assert.ok(tr.netPct < 0);
    assert.equal(tr.bars, 1);
  });

  it('الانعكاس المعاكس يغلق الرابح دائماً حتى في B (خروج اتجاهي لا تمديد)', () => {
    const prev = createPaper(T0);
    const filler = coinView('AAAUSDT', [flip(T0 + BAR, 'LONG', 100)]);
    const c = coinView('BBBUSDT', [
      flip(T0 + BAR, 'LONG', 100), // → B
      flip(T0 + 2 * BAR, 'SHORT', 110), // انعكاس معاكس وهو رابح → إغلاق فوري
    ]);
    const { state, events } = reconcilePaper(prev, [filler, c], T0 + 3 * BAR);
    assert.equal(events.some((e) => e.kind === 'extend'), false);
    assert.equal(state.trades.length, 1);
    assert.ok(approx(state.trades[0].grossPct, 10));
    assert.equal(state.trades[0].group, 'B');
  });

  it('مجموعة A تسلك القاعدة الحالية: إغلاق عند أول FLAT رابح بلا تمديد', () => {
    const prev = createPaper(T0);
    const c = coinView('TESTUSDT', [
      flip(T0 + BAR, 'LONG', 100), // أول مركز → A
      flip(T0 + 2 * BAR, 'FLAT', 110), // رابح → إغلاق فوري (سلوك الأساس)
    ]);
    const { state, events } = reconcilePaper(prev, [c], T0 + 3 * BAR);
    assert.equal(events.some((e) => e.kind === 'extend'), false);
    assert.equal(state.trades.length, 1);
    assert.equal(state.trades[0].group, 'A');
    assert.ok(approx(state.trades[0].grossPct, 10));
    assert.ok(!('extended' in state.trades[0]));
  });

  it('التمديد مرة واحدة لكل مركز: بعد استهلاكه يغلق عند أي تغيير حتى لو رابح', () => {
    const prev = createPaper(T0);
    const filler = coinView('AAAUSDT', [flip(T0 + BAR, 'LONG', 100)]);
    const c = coinView('BBBUSDT', [
      flip(T0 + BAR, 'LONG', 100), // → B
      flip(T0 + 2 * BAR, 'FLAT', 110), // تمديد أول
      flip(T0 + 3 * BAR, 'FLAT', 112), // بعد التمديد: إغلاق فوري رغم الربح
    ]);
    const { state, events } = reconcilePaper(prev, [filler, c], T0 + 4 * BAR);
    assert.equal(events.filter((e) => e.kind === 'extend').length, 1); // تمديد واحد فقط
    assert.equal(state.trades.length, 1);
    assert.ok(approx(state.trades[0].grossPct, 12));
  });

  it('الإغلاق التقريبي بعد فجوة السجل يستثنى من التمديد (بلا أسعار دقيقة)', () => {
    const prev: PaperState = {
      ...createPaper(T0),
      positions: [
        { symbol: 'BBBUSDT', side: 'LONG', entryT: T0 - 10 * BAR, entryPrice: 100, alloc: 1000, group: 'B' },
      ],
      lastFlipT: { BBBUSDT: T0 - 10 * BAR },
    };
    // فجوة: أقدم نقطة أبعد من آخر معالجة → مزامنة تقريبية بالسعر الحالي
    const c = coinView('BBBUSDT', [flip(T0 + BAR, 'FLAT', 120)], { price: 120 });
    const { state, events } = reconcilePaper(prev, [c], T0 + 2 * BAR);
    assert.equal(events.some((e) => e.kind === 'extend'), false);
    assert.equal(state.trades.length, 1);
    assert.equal(state.trades[0].approx, true);
  });

  it('groupStats: توزيع الصفقات على المجموعتين وخارجها مع عدد الممددة', () => {
    const gs = groupStats([
      trade({ group: 'A', win: true, netPct: 1 }),
      trade({ group: 'A', win: false, netPct: -0.5 }),
      trade({ group: 'B', win: true, netPct: 2, extended: true }),
      trade({ win: false, netPct: -0.2 }), // بلا علامة — ما قبل التجربة
    ]);
    assert.equal(gs.A!.trades, 2);
    assert.equal(gs.A!.wins, 1);
    assert.equal(gs.A!.losses, 1);
    assert.ok(approx(gs.A!.netSumPct, 0.5));
    assert.equal(gs.B!.trades, 1);
    assert.equal(gs.B!.extendedTrades, 1);
    assert.ok(approx(gs.B!.netSumPct, 2));
    assert.equal(gs.untagged, 1);
  });
});
