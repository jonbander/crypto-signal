import type { StrategyFlip } from './strategy';

/**
 * نظام السوق على الإطار الأعلى (4 ساعات) — بوابة الاتجاه الأعلى لمحرك 15 دقيقة.
 *
 * الفكرة المستخلصة من المشاريع المفتوحة الرصيدة (منها freqtrade وأطر التداول
 * المؤسسية): قرار الإطار الأدنى لا يجب أن يقاتل اتجاه الإطار الأعلى.
 * النموذج المدقق في هذا المشروع نفسه أثبت ذلك إحصائياً: معامل ربح 2.55 جاء
 * من التداول *مع* نظام 4 ساعات (EMA100/EMA400 + مرشح التقلب)، بينما هبطت
 * سلة العملات -21.7% في الفترة ذاتها.
 *
 * هذا الملف لا يعيد اختراع النظام: يقرأ نقاط التغيّر (flips) المحسوبة أصلاً
 * بواسطة computeValidatedState على شموع 4 ساعات مغلقة، ويجيب عن سؤال واحد:
 * ما الحالة السارية على 4 ساعات في أي لحظة زمنية معينة؟ — بلا أي تسريب مستقبلي.
 */

export type Regime4h = 'LONG' | 'SHORT' | 'FLAT';

/**
 * الحالة السارية على 4 ساعات عند اللحظة t (مللي ثانية).
 * - تعيد undefined إذا كانت نقاط التغيّر لا تغطي اللحظة (قبل أول نقطة) —
 *   يعني ذلك «لا حكم متاح» والمستدعي يتعامل معها كتعطيل للبوابة، لا كحكم مخمّن.
 * - flips مرتبة زمنياً من النموذج المدقق؛ نرضّي الترتيب دفاعياً لتفادي أي اختلال.
 */
export function regimeAt(flips: readonly StrategyFlip[], t: number): Regime4h | undefined {
  if (!Array.isArray(flips) || flips.length === 0) return undefined;
  // ترتيب دفاعي فعلي (لا افتراضاً): أي اختلال في ترتيب المصدر لا يجعل الحكم خاطئاً
  const sorted = [...flips].sort((a, b) => a.effT - b.effT);
  let regime: Regime4h | undefined = undefined;
  for (let i = 0; i < sorted.length; i++) {
    const f = sorted[i];
    if (!f || !isFinite(f.effT)) continue;
    if (f.effT <= t) regime = f.side;
    else break;
  }
  return regime;
}

/** تسمية عربية مختصرة لحالة 4 ساعات — للعرض في الأسباب والسجلات */
export function regimeAr(r: Regime4h | undefined | null): string {
  return r === 'LONG' ? 'صاعد' : r === 'SHORT' ? 'هابط' : r === 'FLAT' ? 'خارج السوق' : 'غير متاح';
}
