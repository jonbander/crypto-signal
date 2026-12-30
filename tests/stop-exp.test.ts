// اختبارات تجربة توسيع الوقف: التناوب الصارم + توسيع الوقف لمجموعة S1 فقط
//
// الدافع: تشريح الخسائر يظهر أن نحو 41% من الخسائر كانت «فرصاً حقيقية» ارتدت لسعر
// الدخول — التجربة تقيس حياً هل وقف 1.75×ATR (بدل 1.5×ATR) يحسّن الصافي بعد الرسوم.
// هذه الاختبارات تحرس هندسة التجربة: تناوب بلا انحياز، ووقف موسّع بالاتجاه الصحيح،
// وحسم يقرأ الوقف المسجَّل كما هو، وإحصاءات مجموعات معزولة.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  nextStopExpGroup,
  widenedStop,
  stopExpGroupStat,
  evaluateSignalFromCandles,
  STOP_MULT_BASE,
  STOP_MULT_WIDE,
  type MemSignal,
} from '../lib/memory';
import type { Candle } from '../lib/indicators';

const BAR = 900_000; // 15 دقيقة
const T0 = 1_733_011_200_000; // 2024-12-01 00:00 UTC

const candle = (t: number, o: number, h: number, l: number, c: number): Candle => ({
  t,
  o,
  h,
  l,
  c,
  v: 1000,
});

const sig = (over: Partial<MemSignal> = {}): MemSignal => ({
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

describe('تناوب مجموعات تجربة توسيع الوقف', () => {
  it('العدّاد الفردي → S0 (الأول)، الزوجي → S1 — تناوب صارم بلا عشوائية', () => {
    assert.equal(nextStopExpGroup(1), 'S0');
    assert.equal(nextStopExpGroup(2), 'S1');
    assert.equal(nextStopExpGroup(3), 'S0');
    assert.equal(nextStopExpGroup(4), 'S1');
  });

  it('التناوب مستقر عبر مئات الإشارات (لا انزلاق ولا انحياز)', () => {
    for (let i = 1; i <= 200; i++) {
      assert.equal(nextStopExpGroup(i), i % 2 === 1 ? 'S0' : 'S1');
    }
  });
});

describe('توسيع الوقف لمجموعة S1 فقط', () => {
  it('شراء: الوقف الموسّع أبعد تحت الدخول بنسبة 1.75/1.5 من مسافة الأساس', () => {
    // أساس: وقف 98.5 من دخول 100 (مسافة 1.5) → الموسّع 98.25 (مسافة 1.75)
    const wide = widenedStop('BUY', 100, 98.5);
    assert.ok(Math.abs(wide - 98.25) < 1e-9, `الوقف الموسّع ${wide} يجب أن يقارب 98.25`);
  });

  it('بيع: الوقف الموسّع أبعد فوق الدخول بنسبة 1.75/1.5 من مسافة الأساس', () => {
    // أساس: وقف 101.5 من دخول 100 → الموسّع 101.75
    const wide = widenedStop('SELL', 100, 101.5);
    assert.ok(Math.abs(wide - 101.75) < 1e-9, `الوقف الموسّع ${wide} يجب أن يقارب 101.75`);
  });

  it('المضاعفات الثابتة مطابقة للتصميم (1.5 أساس · 1.75 تجربة)', () => {
    assert.equal(STOP_MULT_BASE, 1.5);
    assert.equal(STOP_MULT_WIDE, 1.75);
  });
});

describe('الحسم يقرأ الوقف المسجَّل — S1 ينجو حيث تُحسم S0 خسارة', () => {
  it('نفس المسار السعري: وقف الأساس 1.5×ATR يُلمس فتُحسم خسارة، والموسّع 1.75×ATR لا يُلمس فتُحسم ربح', () => {
    // الشموع: انخفاض إلى 98.40 (يلمس وقف الأساس 98.5 دون الموسّع 98.25) ثم ارتداد إلى الهدف 101.5
    const candles: Candle[] = [
      candle(T0 + 1 * BAR, 99.8, 100.1, 98.4, 99.0),
      candle(T0 + 2 * BAR, 99.0, 100.5, 98.8, 100.2),
      candle(T0 + 3 * BAR, 100.2, 101.6, 100.0, 101.2),
    ];
    const base = evaluateSignalFromCandles(sig(), candles);
    assert.equal(base.status, 'loss');
    assert.equal(base.exitPrice, 98.5);

    const wide = evaluateSignalFromCandles(sig({ stop: 98.25, stopExp: 'S1' }), candles);
    assert.equal(wide.status, 'win');
    assert.equal(wide.exitPrice, 101.5);
  });
});

describe('إحصاءات المجموعات من السجل', () => {
  it('تحسب كل مجموعة على حدة وتعزل «فرصة حقيقية» من خسائرها المشرَّحة وعمقها', () => {
    const trades: MemSignal[] = [
      sig({ id: 'a', stopExp: 'S0', status: 'win', pnlPct: 1.5 }),
      sig({
        id: 'b',
        stopExp: 'S0',
        status: 'loss',
        pnlPct: -1.5,
        afterLoss: { tag: 'recover', reboundPct: 1.2, furtherPct: 0 },
      }),
      sig({
        id: 'c',
        stopExp: 'S1',
        status: 'loss',
        pnlPct: -1.75,
        afterLoss: { tag: 'plunge', reboundPct: 0.1, furtherPct: 0.9 },
      }),
      sig({ id: 'd', status: 'win', pnlPct: 1.5 }), // بلا وسم — خارج المجموعتين
    ];
    const s0 = stopExpGroupStat('S0', trades);
    const s1 = stopExpGroupStat('S1', trades);
    assert.ok(s0 && s1);
    assert.equal(s0.recorded, 2);
    assert.equal(s0.decided, 2);
    assert.equal(s0.accuracy, 0.5);
    assert.equal(s0.recoverN, 1);
    assert.equal(s0.stopMult, 1.5);
    assert.equal(s1.recorded, 1);
    assert.equal(s1.stopMult, 1.75);
    assert.equal(s1.avgLossDepthPct, 1.75);
    // صافي S1: -1.75 - 0.2 = -1.95
    assert.equal(s1.avgNetPct, -1.95);
    // الإشارة بلا وسم لا تدخل أي مجموعة
    assert.equal(stopExpGroupStat('S0', trades.filter((t) => !t.stopExp)), null);
    assert.equal(stopExpGroupStat('S1', trades.filter((t) => !t.stopExp)), null);
  });
});
