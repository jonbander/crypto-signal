// اختبارات تشريح الخسارة (afterLoss): كل اختبار يفشل على الكود القديم (بلا تصنيف) وينجح على الجديد
//
// السؤال الذي يجيبها هذا التشريح: عند تسجيل الخسارة، ماذا حدث فعلاً بعد الخروج بالوقف؟
// - recover: الهبوط كان «فرصة حقيقية» — السعر ارتد فوق سعر الدخول خلال 8 شموع
// - plunge: «هبوط حاد» — السعر استمر نصف مسافة الوقف أبعد
// - deteriorate: «تدهور» — أغلق النافذة أخفض من الخروج بلا انهيار
// - chop: «تشوش» — لا استمرار ولا استعادة

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyLossAfter, type MemSignal } from '../lib/memory';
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

const lossSig = (over: Partial<MemSignal> = {}): MemSignal => ({
  id: 'TESTUSDT-0',
  symbol: 'TESTUSDT',
  action: 'BUY',
  time: T0,
  entry: 100,
  target: 106,
  stop: 97,
  conf: 70,
  status: 'loss',
  exitTime: T0 + BAR, // شمعة الخروج (وقت افتتاحها)
  exitPrice: 97,
  pnlPct: -3,
  ...over,
});

/** 8 شموع متابعة مغلقة بعد الخروج (t من T0+2BAR إلى T0+9BAR) — تُغلق الأخيرة عند T0+10BAR */
const windowCandles = (path: Array<[number, number]>): Candle[] =>
  path.map(([i, c], idx, arr) => {
    const prev = idx === 0 ? c : arr[idx - 1][1];
    return candle(T0 + i * BAR, prev, Math.max(prev, c) + 0.05, Math.min(prev, c) - 0.05, c);
  });

describe('classifyLossAfter — شراء (BUY)', () => {
  it('فرصة حقيقية (recover): السعر ارتد فوق سعر الدخول خلال النافذة', () => {
    const candles = windowCandles([
      [2, 97.5], [3, 98], [4, 98.6], [5, 99], [6, 99.5], [7, 99.8], [8, 100.2], [9, 100.3],
    ]);
    const pm = classifyLossAfter(lossSig(), candles);
    assert.ok(pm, 'يجب اكتمال النافذة وإنتاج التشريح');
    assert.equal(pm!.tag, 'recover');
    // أقصى ارتداد: (100.35 - 97)/97 ≈ 3.45%
    assert.ok(pm!.reboundPct >= 3.4);
    assert.ok(pm!.furtherPct <= 0.1);
  });

  it('هبوط حاد (plunge): السعر استمر نصف مسافة الوقف أبعد (تحت 95.5)', () => {
    const candles = windowCandles([
      [2, 96.5], [3, 96.2], [4, 95.8], [5, 95.6], [6, 95.2], [7, 94.8], [8, 94.4], [9, 94.2],
    ]);
    const pm = classifyLossAfter(lossSig(), candles);
    assert.ok(pm);
    assert.equal(pm!.tag, 'plunge');
    // أعمق استمرار: (97 - 94.15)/97 ≈ 2.94%
    assert.ok(pm!.furtherPct >= 2.9);
    assert.ok(pm!.reboundPct <= 0.1);
  });

  it('تدهور (deteriorate): أغلق النافذة أخفض من الخروج دون بلوغ حد الانهيار', () => {
    const candles = windowCandles([
      [2, 96.8], [3, 96.6], [4, 96.9], [5, 96.5], [6, 96.7], [7, 96.3], [8, 96.6], [9, 96.4],
    ]);
    const pm = classifyLossAfter(lossSig(), candles);
    assert.ok(pm);
    assert.equal(pm!.tag, 'deteriorate');
  });

  it('تشوش (chop): لا استمرار ولا استعادة — الإغلاق فوق الخروج دون لمس الدخول', () => {
    const candles = windowCandles([
      [2, 97.2], [3, 97.0], [4, 97.4], [5, 97.1], [6, 97.3], [7, 97.2], [8, 97.5], [9, 97.6],
    ]);
    const pm = classifyLossAfter(lossSig(), candles);
    assert.ok(pm);
    assert.equal(pm!.tag, 'chop');
  });

  it('نافذة غير مكتملة (4 شموع فقط): بلا تشريح حتى تُغلق الثامنة', () => {
    const candles = windowCandles([
      [2, 97.5], [3, 98], [4, 98.5], [5, 99],
    ]);
    assert.equal(classifyLossAfter(lossSig(), candles), undefined);
  });

  it('إشارة رابحة أو مفتوحة: بلا تشريح', () => {
    const candles = windowCandles([
      [2, 97.5], [3, 98], [4, 98.5], [5, 99], [6, 99.5], [7, 100.2], [8, 100.5], [9, 101],
    ]);
    assert.equal(
      classifyLossAfter(lossSig({ status: 'win', exitPrice: 106 }), candles),
      undefined
    );
    assert.equal(classifyLossAfter(lossSig({ status: 'open', exitPrice: undefined }), candles), undefined);
  });
});

describe('classifyLossAfter — بيع (SELL)', () => {
  it('فرصة حقيقية (recover): السعر عاد إلى الدخول بعد إيقاف الشورت', () => {
    const candles = windowCandles([
      [2, 103.5], [3, 103], [4, 102.5], [5, 102], [6, 101.5], [7, 101], [8, 100.3], [9, 99.8],
    ]);
    const pm = classifyLossAfter(
      lossSig({ action: 'SELL', entry: 100, target: 94, stop: 103, exitPrice: 103, pnlPct: -3 }),
      candles
    );
    assert.ok(pm);
    assert.equal(pm!.tag, 'recover');
  });

  it('هبوط حاد للشورت (plunge): السعر استمر صعوداً فوق الوقف نصف المسافة أبعد (فوق 104.5)', () => {
    const candles = windowCandles([
      [2, 103.6], [3, 104], [4, 104.3], [5, 104.6], [6, 105], [7, 105.4], [8, 105.6], [9, 105.8],
    ]);
    const pm = classifyLossAfter(
      lossSig({ action: 'SELL', entry: 100, target: 94, stop: 103, exitPrice: 103, pnlPct: -3 }),
      candles
    );
    assert.ok(pm);
    assert.equal(pm!.tag, 'plunge');
  });
});
