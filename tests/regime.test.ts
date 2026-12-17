// اختبارات وحدة نظام 4 ساعات — عقد الدالة الصريح بلا أي شبكة أو حالة خارجية

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { regimeAt, regimeAr } from '../lib/regime';

const flip = (effT: number, side: 'LONG' | 'SHORT' | 'FLAT', price = 100) => ({ effT, side, price });

describe('regimeAt — الحالة السارية على 4 ساعات', () => {
  const flips = [flip(1000, 'LONG'), flip(2000, 'SHORT'), flip(3000, 'FLAT')];

  it('قبل أول نقطة تغيّر: لا حكم متاح (undefined)', () => {
    assert.equal(regimeAt(flips, 999), undefined);
  });

  it('عند لحظة السريان بالضبط: الحالة الجديدة سارية (effT <= t)', () => {
    assert.equal(regimeAt(flips, 1000), 'LONG');
    assert.equal(regimeAt(flips, 2000), 'SHORT');
    assert.equal(regimeAt(flips, 3000), 'FLAT');
  });

  it('بين النقاط: آخر حالة سارية', () => {
    assert.equal(regimeAt(flips, 1500), 'LONG');
    assert.equal(regimeAt(flips, 2500), 'SHORT');
  });

  it('ترتيب مختل في المدخل لا يفسد الحكم (فرز دفاعي فعلي)', () => {
    const shuffled = [flip(2000, 'SHORT'), flip(3000, 'FLAT'), flip(1000, 'LONG')];
    assert.equal(regimeAt(shuffled, 1500), 'LONG');
    assert.equal(regimeAt(shuffled, 2500), 'SHORT');
    assert.equal(regimeAt(shuffled, 3500), 'FLAT');
    assert.equal(regimeAt(shuffled, 999), undefined);
  });

  it('نقاط غير صالحة (NaN) تُتجاهل ولا تكسر الحلقة', () => {
    const noisy = [flip(Number.NaN, 'SHORT'), flip(1000, 'LONG')];
    assert.equal(regimeAt(noisy, 1200), 'LONG');
  });

  it('مدخلات فارغة أو غير مصفوفة: undefined (تعطيل البوابة لا حكم مخمّن)', () => {
    assert.equal(regimeAt([], 1000), undefined);
    assert.equal(regimeAt(undefined as unknown as [], 1000), undefined);
  });
});

describe('regimeAr — التسمية العربية', () => {
  it('تحويل كل الحالات بأمان بما فيها غير المتاح', () => {
    assert.equal(regimeAr('LONG'), 'صاعد');
    assert.equal(regimeAr('SHORT'), 'هابط');
    assert.equal(regimeAr('FLAT'), 'خارج السوق');
    assert.equal(regimeAr(undefined), 'غير متاح');
    assert.equal(regimeAr(null), 'غير متاح');
  });
});
