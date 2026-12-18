// اختبارات تقييم الإشارات (الحواجز الثلاثية على 8 شموع) — دوال نقية بلا شبكة
//
// قاعدة الحسم الموحّدة: عند لمس الهدف والوقف في الشمعة نفسها يفوز الوقف
// (قاعدة متشائمة) — مطابقة لبروتوكول التحقق الموثق في docs/validation-2026-12.md،
// لأن التسلسل الداخلي للسعر داخل الشمعة غير معروف ولا يُفترض التسلسل المفيد.
// الإحصاءات الحية بذلك تُقاس بمحافظة الباك-تست المعتمد نفسها — وأي عودة للقاعدة
// المتفائلة القديمة تضخّم الدقة وتجب أن تمر عبر عدّة القبول أ/ب (scripts/eval-engine.ts).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSignalFromCandles, type MemSignal } from '../lib/memory';
import type { Candle } from '../lib/indicators';

const MIN15 = 900_000;
const T0 = 1_733_011_200_000; // 2024-12-01 00:00 UTC

const baseSignal = (over: Partial<MemSignal> = {}): MemSignal => ({
  id: 'TESTUSDT-0',
  symbol: 'TESTUSDT',
  action: 'BUY',
  time: T0,
  entry: 100,
  target: 105,
  stop: 95,
  conf: 60,
  status: 'open',
  ...over,
});

const candle = (t: number, o: number, h: number, l: number, c: number): Candle => ({
  t,
  o,
  h,
  l,
  c,
  v: 1000,
});

describe('evaluateSignalFromCandles — شراء (BUY)', () => {
  it('لمس الهدف: فوز بمستوى الهدف بالضبط مع MFE/MAE', () => {
    const sig = evaluateSignalFromCandles(baseSignal(), [candle(T0 + MIN15, 100, 106, 99, 104)]);
    assert.equal(sig.status, 'win');
    assert.equal(sig.exitPrice, 105);
    assert.equal(sig.pnlPct, 5);
    assert.equal(sig.mfe, 6);
    assert.equal(sig.mae, 1);
    assert.equal(sig.exitTime, T0 + MIN15);
  });

  it('لمس الوقف فقط: خسارة بمستوى الوقف', () => {
    const sig = evaluateSignalFromCandles(baseSignal(), [candle(T0 + MIN15, 100, 100.5, 94, 96)]);
    assert.equal(sig.status, 'loss');
    assert.equal(sig.exitPrice, 95);
    assert.equal(sig.pnlPct, -5);
    assert.equal(sig.mfe, 0.5);
    assert.equal(sig.mae, 6);
  });

  it('لمس الهدف والوقف في الشمعة نفسها: الوقف يفوز (قاعدة متشائمة — انظر الترويسة)', () => {
    const sig = evaluateSignalFromCandles(baseSignal(), [candle(T0 + MIN15, 100, 106, 94, 100)]);
    assert.equal(sig.status, 'loss');
    assert.equal(sig.exitPrice, 95);
    assert.equal(sig.pnlPct, -5);
    assert.equal(sig.mfe, 6);
    assert.equal(sig.mae, 6);
  });

  it('شمعة الإشارة نفسها مستبعدة من التقييم (لا حسم على قيم شمعة وقت الإصدار)', () => {
    const sig = evaluateSignalFromCandles(baseSignal(), [candle(T0, 100, 106, 94, 100)]);
    assert.equal(sig.status, 'open');
  });

  it('انتهاء الأفق دون لمس الحاجزين: حسم عند إغلاق آخر شمعة في الأفق', () => {
    const candles: Candle[] = [];
    for (let i = 1; i <= 8; i++) {
      candles.push(candle(T0 + i * MIN15, 100, 100.6, 99.4, 100.3));
    }
    const sig = evaluateSignalFromCandles(baseSignal(), candles);
    assert.equal(sig.status, 'neutral'); // pnl = +0.3 بين عتبي ±0.4
    assert.equal(sig.exitPrice, 100.3);
    assert.equal(sig.exitTime, T0 + 8 * MIN15);
  });

  it('أفق غير مكتمل: تبقى الإشارة مفتوحة', () => {
    const sig = evaluateSignalFromCandles(baseSignal(), [
      candle(T0 + MIN15, 100, 100.5, 99.5, 100.1),
      candle(T0 + 2 * MIN15, 100, 100.4, 99.6, 100.2),
    ]);
    assert.equal(sig.status, 'open');
  });

  it('إشارة محسومة مسبقاً تُعاد كما هي (لا تقييم ثانٍ)', () => {
    const decided = baseSignal({ status: 'loss', pnlPct: -5 });
    const sig = evaluateSignalFromCandles(decided, [candle(T0 + MIN15, 100, 106, 99, 104)]);
    assert.equal(sig, decided);
  });
});

describe('evaluateSignalFromCandles — بيع (SELL) — مرآة القواعد', () => {
  it('لمس الهدف الأدنى: فوز موجب', () => {
    const sig = evaluateSignalFromCandles(
      baseSignal({ action: 'SELL', target: 95, stop: 105 }),
      [candle(T0 + MIN15, 100, 100.5, 94, 96)]
    );
    assert.equal(sig.status, 'win');
    assert.equal(sig.exitPrice, 95);
    assert.equal(sig.pnlPct, 5);
  });

  it('لمس الوقف الأعلى: خسارة', () => {
    const sig = evaluateSignalFromCandles(
      baseSignal({ action: 'SELL', target: 95, stop: 105 }),
      [candle(T0 + MIN15, 100, 106, 99, 104)]
    );
    assert.equal(sig.status, 'loss');
    assert.equal(sig.exitPrice, 105);
    assert.equal(sig.pnlPct, -5);
  });

  it('لمس الهدف والوقف في الشمعة نفسها (بيع): الوقف يفوز — مرآة القاعدة المتشائمة', () => {
    const sig = evaluateSignalFromCandles(
      baseSignal({ action: 'SELL', target: 95, stop: 105 }),
      [candle(T0 + MIN15, 100, 106, 94, 100)]
    );
    assert.equal(sig.status, 'loss');
    assert.equal(sig.exitPrice, 105);
    assert.equal(sig.pnlPct, -5);
  });
});

describe('evaluateSignalFromCandles — MFE/MAE تراكميان عبر الشموع', () => {
  it('يحتفظان بأقصى قيمة عبر كامل الأفق وليس قيمة الشمعة الأخيرة', () => {
    // أفق كامل (8 شموع) بلا لمس حاجزين: الحسم عند شمعة الثامنة، وMFE/MAE من كل الشموع
    const candles = [
      candle(T0 + MIN15, 100, 103, 99, 102),
      candle(T0 + 2 * MIN15, 102, 104.8, 97.5, 103), // أقصى ارتفاع مؤيد
      candle(T0 + 3 * MIN15, 103, 103.2, 97.5, 99), // أقصى هبوط معاكس
    ];
    for (let i = 4; i <= 8; i++) {
      candles.push(candle(T0 + i * MIN15, 100, 100.6, 99.4, 100.3));
    }
    const sig = evaluateSignalFromCandles(baseSignal(), candles);
    assert.equal(sig.status, 'neutral'); // إغلاق الشمعة الثامنة +0.3%
    assert.equal(sig.mfe, 4.8);
    assert.equal(sig.mae, 2.5);
  });

  it('أفق جزئي: تبقى الإشارة مفتوحة بلا mfe/mae — تُثبّت لحظة الحسم فقط', () => {
    const sig = evaluateSignalFromCandles(baseSignal(), [
      candle(T0 + MIN15, 100, 103, 99, 102),
      candle(T0 + 2 * MIN15, 102, 104.8, 97.5, 103),
      candle(T0 + 3 * MIN15, 103, 103.2, 97.5, 99),
    ]);
    assert.equal(sig.status, 'open');
    assert.equal(sig.mfe, undefined);
    assert.equal(sig.mae, undefined);
  });
});
