// اختبارات تجربة مناطق القيمة (VZP): POC من ملف حجم-السعر، ووسم قرائي بلا تسريب
// مستقبلي، وفئات ثابتة للجميع، وإحصاءات فئات معزولة. الدافع: زعم أدوات مناطق القيمة
// (Volume Profile / AVWAP) أن القرب من POC يحسّن الدخول — ونحن نقيس الزعم بدل تبنيه:
// الوسم قرائي خالص لا يلمس القرار ولا الهدف ولا الوقف.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  pocOf,
  valueZoneTag,
  vzpBucketStat,
  lastFiniteOf,
  VZP_LOOKBACK,
  VZP_NEAR_ATR,
  VZP_FAR_ATR,
  type MemSignal,
} from '../lib/memory';
import type { Candle } from '../lib/indicators';

const BAR = 900_000; // 15 دقيقة
const T0 = 1_733_011_200_000; // 2024-12-01 00:00 UTC

const candle = (t: number, o: number, h: number, l: number, c: number, v: number): Candle => ({
  t,
  o,
  h,
  l,
  c,
  v,
});

describe('ثوابت التجربة', () => {
  it('الفئات والنافذة مثبتة كما في التصميم', () => {
    assert.equal(VZP_LOOKBACK, 200);
    assert.equal(VZP_NEAR_ATR, 0.5);
    assert.equal(VZP_FAR_ATR, 1.5);
  });
});

describe('POC من ملف حجم-السعر', () => {
  it('الشريحة الأثقل حجمًا تحدد POC — ثقل مركوز عند 100 يعيد POC قرب 100', () => {
    const candles: Candle[] = [];
    for (let i = 0; i < 40; i++) candles.push(candle(T0 + i * BAR, 119, 121, 118, 120, 10));
    for (let i = 40; i < 50; i++) candles.push(candle(T0 + i * BAR, 99, 101, 98, 100, 5000));
    const poc = pocOf(candles)!;
    assert.ok(Math.abs(poc - 100) < 2, `POC ${poc} يجب أن يقارب 100`);
  });

  it('نطاق معدوم (كل السعر في نقطة) يعيد آخر إغلاق — لا قيمة مُختلقة', () => {
    const candles = [candle(T0, 50, 50, 50, 50, 100), candle(T0 + BAR, 50, 50, 50, 50, 100)];
    assert.equal(pocOf(candles), 50);
  });

  it('لا شموع أو عدد شرائح غير صالح → null', () => {
    assert.equal(pocOf([]), null);
    assert.equal(pocOf([candle(T0, 1, 2, 0.5, 1.5, 10)], 0), null);
  });
});

describe('وسم مناطق القيمة — قرائي بلا تسريب مستقبلي', () => {
  const ATR = 2;
  const win: Candle[] = [];
  for (let i = 0; i < 30; i++) win.push(candle(T0 + i * BAR, 99, 101, 98, 100, 1000));
  const poc = pocOf(win)!;

  it('الفئات الثابتة: أقل من 0.5×ATR → NEAR · ما بينهما → MID · 1.5×ATR فأبعد → FAR', () => {
    const near = valueZoneTag(win, ATR, poc + 0.45 * ATR)!;
    const mid = valueZoneTag(win, ATR, poc + 1.0 * ATR)!;
    const far = valueZoneTag(win, ATR, poc + 2.0 * ATR)!;
    assert.equal(near.bucket, 'NEAR');
    assert.equal(mid.bucket, 'MID');
    assert.equal(far.bucket, 'FAR');
    assert.ok(Math.abs(near.distAtr - 0.45) < 0.01);
  });

  it('المسافة بالقيمة المطلقة — الدخول تحت POC يعدو فوقه', () => {
    const below = valueZoneTag(win, ATR, poc - 0.45 * ATR)!;
    assert.equal(below.bucket, 'NEAR');
  });

  it('الوسم يقرأ نافذة مقطوعة حتى شمعة الإشارة فقط — شموع لاحقة لا تغيّر ماضي السجل', () => {
    // 50 شمعة ثقيلة عند 150 ثم 200 شمعة خفيفة عند 100: النافذة الأخيرة (200 شمعة) هي المقروءة
    const long: Candle[] = [];
    for (let i = 0; i < 50; i++) long.push(candle(T0 + i * BAR, 149, 151, 148, 150, 10000));
    for (let i = 50; i < 250; i++) long.push(candle(T0 + i * BAR, 99, 101, 98, 100, 1000));
    const fullPoc = pocOf(long)!;
    assert.ok(fullPoc > 140, `الثقل القديم عند 150 — POC الكامل ${fullPoc}`);
    // الوسم على المصفوفة الكاملة يطابق وسم نافذة آخر 200 شمعة حصراً — لا انجراف للتاريخ القديم
    const tagged = valueZoneTag(long, ATR, 100)!;
    const fromWindow = valueZoneTag(long.slice(-VZP_LOOKBACK), ATR, 100)!;
    assert.equal(tagged.bucket, fromWindow.bucket);
    assert.equal(tagged.distAtr, fromWindow.distAtr);
    assert.notEqual(tagged.bucket, 'FAR'); // لو قُرئ التاريخ الكامل لانقلبت الفئة إلى FAR
    // والمقطوعة حتى فهرس تاريخي تعطي الوسم الذي كان سيُسجل لحظتها (الثقل القديم عند 150)
    const historical = valueZoneTag(long.slice(0, 121), ATR, 100)!;
    assert.equal(historical.bucket, 'FAR');
  });

  it('حماية المدخلات: ATR معدوم أو صفر أو لا شموع → null بلا وسم', () => {
    assert.equal(valueZoneTag(win, NaN, 100), null);
    assert.equal(valueZoneTag(win, 0, 100), null);
    assert.equal(valueZoneTag([], ATR, 100), null);
  });
});

describe('lastFiniteOf', () => {
  it('آخر قيمة منتهية تتجاوز NaN الطرفية، والفراغ يعيد NaN', () => {
    assert.equal(lastFiniteOf([NaN, 3, NaN]), 3);
    assert.equal(lastFiniteOf([1, 2]), 2);
    assert.ok(Number.isNaN(lastFiniteOf([])));
  });
});

describe('إحصاءات فئات VZP من السجل', () => {
  const sig = (over: Partial<MemSignal>): MemSignal => ({
    id: 'TESTUSDT-0',
    symbol: 'TESTUSDT',
    action: 'BUY',
    time: T0,
    entry: 100,
    target: 101.5,
    stop: 98.5,
    conf: 60,
    status: 'open',
    ...over,
  });

  it('تحسب كل فئة على حدة بعد خصم الرسوم وتعزل ما لا وسم له', () => {
    const trades: MemSignal[] = [
      sig({ id: 'a', vzpBucket: 'NEAR', vzpDistAtr: 0.2, status: 'win', pnlPct: 1.5 }),
      sig({ id: 'b', vzpBucket: 'NEAR', vzpDistAtr: 0.4, status: 'loss', pnlPct: -1.5 }),
      sig({ id: 'c', vzpBucket: 'FAR', vzpDistAtr: 2.1, status: 'loss', pnlPct: -1.0 }),
      sig({ id: 'd', status: 'win', pnlPct: 1.5 }), // بلا وسم — خارج الفئات
    ];
    const near = vzpBucketStat('NEAR', trades)!;
    const far = vzpBucketStat('FAR', trades)!;
    assert.equal(near.recorded, 2);
    assert.equal(near.decided, 2);
    assert.equal(near.accuracy, 0.5);
    // الصافي: (1.5-0.2) و (-1.5-0.2) → المتوسط -0.2
    assert.ok(Math.abs(near.avgNetPct! + 0.2) < 1e-9);
    assert.ok(Math.abs(near.pfNet! - 1.3 / 1.7) < 0.01);
    assert.equal(far.recorded, 1);
    assert.ok(Math.abs(far.avgNetPct! + 1.2) < 1e-9);
    // بلا وسم لا تدخل أي فئة، والفئة الفارغة تعيد null
    assert.equal(vzpBucketStat('NEAR', trades.filter((t) => !t.vzpBucket)), null);
    assert.equal(vzpBucketStat('MID', trades), null);
  });

  it('المفتوحة تُعدّ مسجلة لا محسومة', () => {
    const open = [sig({ id: 'o', vzpBucket: 'MID', vzpDistAtr: 0.9 })];
    const mid = vzpBucketStat('MID', open)!;
    assert.equal(mid.recorded, 1);
    assert.equal(mid.decided, 0);
    assert.equal(mid.accuracy, null);
    assert.equal(mid.avgNetPct, null);
  });
});
