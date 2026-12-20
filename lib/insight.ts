/**
 * طبقة الفهم — من القياس المتراكم إلى استنتاج قابل للفعل
 *
 * المشكلة التي تحلها هذه الطبقة: الذاكرة تقيس كل شيء (معايرة الثقة، دقة الأنظمة،
 * تشريح الخسائر، جدوى كل عملة، اقتصاديات الرسوم) لكن القياسات تبقى جداول
 * تُقرأ بالعين — لا أحد يحولها إلى استنتاج. هنا تُشتق الاستنتاجات آلياً في كل
 * دورة جمع من الذاكرة الخام وحدها: كل استنتاج جملة عربية مبنية على أرقام
 * مقيسة مع الدليل والإجراء المقترح وشدته — تُخزن في memory.json وتُعرض
 * في MEMORY.md وAPI الذاكرة.
 *
 * مبادئ صارمة (نفس ثقافة المستودع):
 * - دوال نقية بلا حالة ولا شبكة — قابلة للاختبار والتحقق walk-forward.
 * - لا افتراض ولا قيمة يدوية: كل رقم في الاستنتاج من الإشارات المحسومة فعلاً.
 * - الاستنتاج يوصي ولا ينفّذ: أي تغيير سلوكي (حجب/تفعيل بوابة) يتطلب دليل
 *   walk-forward كما في gate.ts — فلا يقلب الاستنتاج السلوك من تلقاء نفسه.
 * - الثقة المعايرة (confAdj) هي الجسر الوحيد إلى القرار: احتمال النجاح المقيس
 *   من السجل المحسوم قبله (empirical-Bayes كما في gate.ts) — يُسجل مع كل
 *   إشارة جديدة بجانب الثقة المعلنة، فيتراكم دليل «هل المعايرة نفسها تصدق؟».
 */

import type { MemSignal } from './memory';
import { calibrateEv, walkForwardGate, GATE_MIN_RESOLVED, type GateSample } from './gate';

// ---------- الأنواع ----------

export type InsightArea =
  | 'economics' // اقتصاديات الرسوم: حد التعادل مقابل الدقة الفعلية
  | 'calibration' // صدق نطاقات الثقة المعلنة
  | 'coin' // جدوى العملة بعد الرسوم
  | 'regime' // التوافق مع نظام 4 ساعات
  | 'losses' // بنية الخسائر (تشريح ما بعد الوقف)
  | 'horizon' // ماذا يكشف MFE/MAE عن الأهداف والوقف
  | 'gate'; // جاهزية الحجب التنفيذي بالدليل

export type InsightSeverity = 'critical' | 'warn' | 'good' | 'info';

export interface Insight {
  /** مفتاح ثابت للاستنتاج — يسمح للواجهة والمقارنات بتتبعه عبر الدورات */
  key: string;
  area: InsightArea;
  title: string;
  detail: string;
  action: string;
  severity: InsightSeverity;
  /** حجم العينة التي بُني عليها الاستنتاج (إشارات محسومة) */
  n: number;
  evidence: Record<string, number | null>;
}

export interface InsightState {
  at: number;
  summary: string;
  insights: Insight[];
}

// ---------- أدوات تنسيق ----------

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const r2 = (x: number) => Number(x.toFixed(2));
const r3 = (x: number) => Number(x.toFixed(3));

export function severityAr(s: InsightSeverity): string {
  return s === 'critical' ? 'حرجة' : s === 'warn' ? 'تحذير' : s === 'good' ? 'إيجابي' : 'معلومة';
}

/** تسمية عربية لمجال الاستنتاج — للجداول في MEMORY.md والواجهة */
export function areaAr(a: InsightArea): string {
  return a === 'economics'
    ? 'اقتصاديات الرسوم'
    : a === 'calibration'
      ? 'معايرة الثقة'
      : a === 'coin'
        ? 'جدوى العملة'
        : a === 'regime'
          ? 'نظام 4 ساعات'
          : a === 'losses'
            ? 'بنية الخسائر'
            : a === 'horizon'
              ? 'الأفق والأهداف'
              : 'بوابة التوقع';
}

const SEVERITY_RANK: Record<InsightSeverity, number> = { critical: 0, warn: 1, good: 2, info: 3 };

// حدود دلاء الثقة — مطابقة لحدود CALIB_BUCKETS في memory.ts (نسخة محلية
// لأن الاستنتاج دوال نقية لا تستورد حالة الذاكرة)
const INSIGHT_CALIB_BUCKETS = [
  { lo: 0, hi: 50, label: 'أقل من 50', key: '<50' },
  { lo: 50, hi: 70, label: '50–70', key: '50-70' },
  { lo: 70, hi: 85, label: '70–85', key: '70-85' },
  { lo: 85, hi: 1000, label: '85 فأكثر', key: '85+' },
] as const;

const MIN_CALIB_N = 10; // أدنى عينة لإصدار حكم معايرة على نطاق
const MIN_COIN_N = 15; // أدنى عينة لحكم جدوى عملة
const MIN_REGIME_N = 15; // أدنى عينة لكل مجموعة نظام
const MIN_LOSS_N = 15; // أدنى خسائر مشرّحة لحكم بنية الخسائر
const MIN_HORIZON_N = 20; // أدنى إشارات بأثر MFE/MAE لحكم الأفق
const MIN_ECON_N = 30; // أدنى عينة لحكم اقتصاديات الرسوم

// ---------- استنتاجات مجالية ----------

/** اقتصاديات الرسوم: ما الدقة اللازمة للتعادل، وأين نقف منها فعلاً؟ */
function economicsInsight(
  resolved: MemSignal[],
  wins: MemSignal[],
  losses: MemSignal[],
  feePct: number
): Insight | null {
  const n = resolved.length;
  if (n < MIN_ECON_N || wins.length === 0 || losses.length === 0) return null;
  const acc = wins.length / n;
  const winSize = wins.reduce((a, s) => a + (s.pnlPct ?? 0), 0) / wins.length;
  const lossSize = losses.reduce((a, s) => a + Math.abs(s.pnlPct ?? 0), 0) / losses.length;
  if (winSize <= 0 || lossSize <= 0) return null;
  const beAcc = (lossSize + feePct) / (winSize + lossSize);
  const gapPts = (beAcc - acc) * 100;
  // كم مضاعفة الرابح المطلوبة للتعادل عند الدقة الحالية؟ حل acc·w − (1−acc)·l − fee = 0
  const requiredWin = ((1 - acc) * lossSize + feePct) / acc;
  const winMult = winSize > 0 ? requiredWin / winSize : null;
  const severity: InsightSeverity = gapPts <= 0 ? 'good' : gapPts > 8 ? 'critical' : gapPts > 4 ? 'warn' : 'info';
  return {
    key: 'economics',
    area: 'economics',
    title: gapPts > 0 ? `الفجوة الاقتصادية: ${gapPts.toFixed(1)} نقطة دقة تفصلنا عن التعادل` : 'الحافة تغطي الرسوم فعلاً',
    detail:
      `الدقة الفعلية ${pct(acc)} مقابل حد التعادل ${pct(beAcc)} (رابح ${r2(winSize)}% · خاسر ${r2(lossSize)}% · رسم ${feePct}%). ` +
      (gapPts > 0
        ? `المسار الآخر: ربح الرابح ×${r2(winMult ?? 0)} بنفس الدقة (أفق أطول أو وقف أضيق حكمة) يعيد التعادل دون نقطة دقة واحدة.`
        : 'التوقع الصافي موجب — الحافة تكفي تغطية الرسوم.'),
    action:
      gapPts > 0
        ? 'التحسين بالحافة لا بالعدد: أفق أطول للرابح أو خروج أذكى قبل أن ترفع الدقة نفسها'
        : 'الحفاظ على المعايير الحالية ومراقبة تدهورها',
    severity,
    n,
    evidence: { accuracy: r3(acc), breakEven: r3(beAcc), gapPts: r2(gapPts), winSize: r2(winSize), lossSize: r2(lossSize), winMult: winMult === null ? null : r2(winMult) },
  };
}

/** صدق نطاقات الثقة: هل النطاق المعلن يصدق فعلاً؟ */
function calibrationInsights(resolved: MemSignal[]): Insight[] {
  const out: Insight[] = [];
  for (const b of INSIGHT_CALIB_BUCKETS) {
    const inB = resolved.filter((s) => s.conf >= b.lo && s.conf < b.hi);
    if (inB.length < MIN_CALIB_N) continue;
    const actual = inB.filter((s) => s.status === 'win').length / inB.length;
    const declared = Math.min(100, (b.lo + Math.min(b.hi, 100)) / 2) / 100;
    const delta = actual - declared;
    const key = `calibration:${b.key}`;
    if (delta <= -0.12) {
      out.push({
        key,
        area: 'calibration',
        title: `نطاق الثقة «${b.label}» متفائل بـ ${(Math.abs(delta) * 100).toFixed(0)} نقطة`,
        detail: `يعلن النموذج ${pct(declared)} داخل هذا النطاق بينما الدقة الفعلية ${pct(actual)} على ${inB.length} إشارة محسومة — الثقة هنا مكيّفة لا مقيسة.`,
        action: 'اعتمد confAdj (الاحتمال المقيس من السجل) بجانب الثقة المعلنة — يُسجل مع كل إشارة جديدة منذ تفعيل طبقة الفهم',
        severity: 'warn',
        n: inB.length,
        evidence: { declared: r3(declared), actual: r3(actual), deltaPts: r2(delta * 100) },
      });
    } else if (delta >= 0.08) {
      out.push({
        key,
        area: 'calibration',
        title: `نطاق الثقة «${b.label}» متحفظ — أداءه أفضل من إعلانه`,
        detail: `الدقة الفعلية ${pct(actual)} على ${inB.length} إشارة مقابل ${pct(declared)} معلنة — النموذج يقلل من شأن نفسه هنا.`,
        action: 'مرشح لرفع العتبة الداخلية للنطاق لاحقاً بعد نافذة أطول — قياساً لا نزوعاً',
        severity: 'good',
        n: inB.length,
        evidence: { declared: r3(declared), actual: r3(actual), deltaPts: r2(delta * 100) },
      });
    } else {
      out.push({
        key,
        area: 'calibration',
        title: `نطاق الثقة «${b.label}» معاير جيداً`,
        detail: `الفارق بين المعلن ${pct(declared)} والفعلي ${pct(actual)} ضمن 12 نقطة مئوية على ${inB.length} إشارة — الثقة هنا تصدق.`,
        action: 'لا تغيير — الاستمرار بالقياس',
        severity: 'info',
        n: inB.length,
        evidence: { declared: r3(declared), actual: r3(actual), deltaPts: r2(delta * 100) },
      });
    }
  }
  return out;
}

/** جدوى كل عملة بعد الرسوم — من أدلتها الخاصة */
function coinInsights(resolved: MemSignal[], feePct: number): Insight[] {
  const bySym = new Map<string, MemSignal[]>();
  for (const s of resolved) {
    const arr = bySym.get(s.symbol) ?? [];
    arr.push(s);
    bySym.set(s.symbol, arr);
  }
  const out: Insight[] = [];
  for (const [symbol, arr] of bySym) {
    const n = arr.length;
    if (n < MIN_COIN_N) continue;
    const nets = arr.map((s) => (s.pnlPct ?? 0) - feePct);
    const sumW = nets.filter((x) => x > 0).reduce((a, x) => a + x, 0);
    const sumL = nets.filter((x) => x < 0).reduce((a, x) => a - x, 0);
    const netPf = sumL > 0 ? sumW / sumL : null;
    const expectancyNet = nets.reduce((a, x) => a + x, 0) / n;
    const wins = arr.filter((s) => s.status === 'win').length;
    const key = `coin:${symbol}`;
    if (netPf !== null && netPf < 1 && expectancyNet < 0) {
      const critical = n >= 40 && netPf < 0.85;
      out.push({
        key,
        area: 'coin',
        title: `${symbol.replace('USDT', '')}: سالبة صافياً بعد الرسوم (PF صافي ${r2(netPf)})`,
        detail: `${n} إشارة محسومة · دقة ${pct(wins / n)} · توقع صافي ${r3(expectancyNet)}% لكل إشارة — الخسارة بنيوية في هذه العملة لا نتيجة سوء حظ.`,
        action: 'إقصاء من الأولوية تلقائياً — تعود عند تحسن الدليل (منطق بوابة أدلة الورقي نفسه)',
        severity: critical ? 'critical' : 'warn',
        n,
        evidence: { netPf: r2(netPf), expectancyNet: r3(expectancyNet), accuracy: r3(wins / n) },
      });
    } else if (netPf !== null && netPf >= 1.05) {
      out.push({
        key,
        area: 'coin',
        title: `${symbol.replace('USDT', '')}: مجتازة للرسوم (PF صافي ${r2(netPf)})`,
        detail: `${n} إشارة محسومة · توقع صافي +${r3(expectancyNet)}% لكل إشارة بعد رسوم ${feePct}% — الحافة حقيقية هنا.`,
        action: 'مرشحة للأولوية عند تخصيص الرصد والحد الأقصى للإشارات',
        severity: 'good',
        n,
        evidence: { netPf: r2(netPf), expectancyNet: r3(expectancyNet), accuracy: r3(wins / n) },
      });
    } else {
      out.push({
        key,
        area: 'coin',
        title: `${symbol.replace('USDT', '')}: على حد الرسوم`,
        detail: `${n} إشارة · PF صافي ${netPf === null ? '—' : r2(netPf)} · توقع صافي ${r3(expectancyNet)}% — لا حافة واضحة بعد.`,
        action: 'مراقبة دون تغيير',
        severity: 'info',
        n,
        evidence: { netPf: netPf === null ? null : r2(netPf), expectancyNet: r3(expectancyNet), accuracy: r3(wins / n) },
      });
    }
  }
  return out.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.key.localeCompare(b.key));
}

/** التوافق مع نظام 4 ساعات: هل الإشارات المعاكسة تدفع ثمناً مقيساً؟ */
function regimeInsight(resolved: MemSignal[], feePct: number): Insight | null {
  const grp = (mode: 'aligned' | 'counter'): MemSignal[] =>
    resolved.filter((s) => {
      const r = s.regime4h;
      if (!r || r === 'FLAT') return false;
      const aligned = (s.action === 'BUY' && r === 'LONG') || (s.action === 'SELL' && r === 'SHORT');
      return mode === 'aligned' ? aligned : !aligned;
    });
  const aligned = grp('aligned');
  const counter = grp('counter');
  if (aligned.length < MIN_REGIME_N || counter.length < MIN_REGIME_N) return null;
  const accA = aligned.filter((s) => s.status === 'win').length / aligned.length;
  const accC = counter.filter((s) => s.status === 'win').length / counter.length;
  const netCounter = counter.map((s) => (s.pnlPct ?? 0) - feePct).reduce((a, x) => a + x, 0) / counter.length;
  const evidence = {
    alignedAcc: r3(accA),
    counterAcc: r3(accC),
    counterNetExpectancy: r3(netCounter),
    alignedN: aligned.length,
    counterN: counter.length,
  };
  if (netCounter < 0 && accA - accC >= 0.05) {
    return {
      key: 'regime',
      area: 'regime',
      title: 'الإشارات المعاكسة لنظام 4 ساعات تدفع ثمناً مقيساً',
      detail: `دقة المتوافقة ${pct(accA)} مقابل ${pct(accC)} للمعاكسة، وتوقع المعاكسة الصافي ${r3(netCounter)}% لكل إشارة على ${counter.length} إشارة — الدليل تراكم لصالح الاتجاه الأعلى.`,
      action: 'الدليل يدعم تفعيل REGIME_GATE=on بعد تأكيد نافذة أطول — البوابة جاهزة منطقياً في engine.ts ولا تحتاج كوداً جديداً',
      severity: 'warn',
      n: aligned.length + counter.length,
      evidence,
    };
  }
  if (netCounter > 0) {
    return {
      key: 'regime',
      area: 'regime',
      title: 'المعاكسة للنظام مربحة في النافذة الحالية — البوابة تبقى معطلة',
      detail: `توقع الإشارات المعاكسة الصافي +${r3(netCounter)}% على ${counter.length} إشارة مقابل دقة متوافقة ${pct(accA)} — حجبها الآن يهدر حافة مقيسة.`,
      action: 'الاستمرار بوضع القياس (نفس قرار اختبار أ/ب السابق) — الجدول يبقى مراقباً',
      severity: 'info',
      n: aligned.length + counter.length,
      evidence,
    };
  }
  return {
    key: 'regime',
    area: 'regime',
    title: 'لا فائدة مقيسة من الحجب ولا منه — عينة الحكم لم تكتمل',
    detail: `دقة المتوافقة ${pct(accA)} · المعاكسة ${pct(accC)} · توقع المعاكسة الصافي ${r3(netCounter)}% على ${counter.length} إشارة.`,
    action: 'الاستمرار بالقياس حتى ينحاز الدليل بوضوح',
    severity: 'info',
    n: aligned.length + counter.length,
    evidence,
  };
}

/** بنية الخسائر: هل الوقف ضيق أم مناسب؟ من تشريح ما بعد الخروج */
function lossStructureInsight(resolved: MemSignal[]): Insight | null {
  const tagged = resolved.filter((s) => s.status === 'loss' && s.afterLoss);
  const n = tagged.length;
  if (n < MIN_LOSS_N) return null;
  const share = (tag: string) => tagged.filter((s) => s.afterLoss!.tag === tag).length / n;
  const recover = share('recover');
  const plunge = share('plunge');
  const evidence = { recoverShare: r2(recover), plungeShare: r2(plunge), n };
  if (recover >= 0.4) {
    return {
      key: 'loss-structure',
      area: 'losses',
      title: `الوقف ضيق: ${pct(recover)} من الخسائر كانت فرصاً حقيقية ارتدت لسعر الدخول`,
      detail: `${Math.round(recover * n)} من ${n} خسارة مشرّحة عاد السعر بعدها إلى مستوى الدخول — الفكرة كانت صحيحة والوقف استبقها قبل أن تؤتي.`,
      action: 'اختبار أ/ب مبرر: توسيع الوقف من 1.5×ATR إلى 1.75×ATR على شريحة حية وقياس الصافي قبل التعميم',
      severity: 'warn',
      n,
      evidence,
    };
  }
  if (plunge >= 0.4) {
    return {
      key: 'loss-structure',
      area: 'losses',
      title: `الوقف مناسب: ${pct(plunge)} من الخسائر استمرت هبوطاً بعده`,
      detail: `${Math.round(plunge * n)} من ${n} خسارة مشرّحة كانت هبوطاً حاداً استمر نصف مسافة الوقف أبعد — الخروج أنقذ من عمق أكبر لا استباق لفرصة.`,
      action: 'لا توسيع للوقف — الحماية تعمل كما صُممت',
      severity: 'good',
      n,
      evidence,
    };
  }
  return {
    key: 'loss-structure',
    area: 'losses',
    title: 'بنية الخسائر متوازنة — لا نمط dominant',
    detail: `ارتداد ${pct(recover)} · استمرار ${pct(plunge)} من ${n} خسارة مشرّحة — لا دليل على وقف ضيق أو فضفاض.`,
    action: 'الاستمرار بالقياس',
    severity: 'info',
    n,
    evidence,
  };
}

/** ماذا يكشف MFE/MAE عن الأهداف والوقف — كمية الحركة التي أهدرناها */
function horizonInsight(resolved: MemSignal[]): Insight | null {
  const withExc = resolved.filter((s) => s.mfe !== undefined);
  if (withExc.length < MIN_HORIZON_N) return null;
  const wins = withExc.filter((s) => s.status === 'win' && (s.pnlPct ?? 0) > 0);
  const losses = withExc.filter((s) => s.status === 'loss');
  const avg = (arr: MemSignal[], f: (s: MemSignal) => number) =>
    arr.length > 0 ? arr.reduce((a, s) => a + f(s), 0) / arr.length : null;
  const avgMfeWin = avg(wins, (s) => s.mfe ?? 0);
  const avgWinGross = avg(wins, (s) => s.pnlPct ?? 0);
  const avgMfeLoss = avg(losses, (s) => s.mfe ?? 0);
  const avgStopDist =
    losses.length > 0
      ? losses.reduce((a, s) => a + (Math.abs(s.entry - s.stop) / Math.max(s.entry, 1e-9)) * 100, 0) / losses.length
      : null;
  if (avgMfeWin === null || avgStopDist === null || avgStopDist <= 0) return null;
  // استنتاج الأفق يحتاج الخسائر المشروحة بأثرها أيضاً — بلا خسائر ذات MFE لا معنى لنسبة «الفكرة صحيحة أولاً»
  if (avgMfeLoss === null) return null;
  const leftOnTable = avgWinGross !== null && avgWinGross > 0 ? avgMfeWin - avgWinGross : null;
  const ideaRightFirst = avgMfeLoss / avgStopDist;
  const evidence = {
    avgMfeWin: avgMfeWin === null ? null : r2(avgMfeWin),
    avgWinGross: avgWinGross === null ? null : r2(avgWinGross),
    leftOnTable: leftOnTable === null ? null : r2(leftOnTable),
    avgMfeLoss: avgMfeLoss === null ? null : r2(avgMfeLoss),
    avgStopDist: r2(avgStopDist),
    ideaRightFirstRatio: r2(ideaRightFirst),
    n: withExc.length,
  };
  if (ideaRightFirst >= 0.7) {
    return {
      key: 'horizon',
      area: 'horizon',
      title: 'الفكرة كانت صحيحة قبل الخروج في المتوسط — الحركة المضادة أكلت أرباحاً حقيقية',
      detail: `الرابح المتحقق ${r2(avgWinGross ?? 0)}% بينما أقصى ارتفاع لمسه ${r2(avgMfeWin)}% (ضائع ${leftOnTable !== null ? r2(leftOnTable) : '—'}%), وعلى الخاسر وصل الاتجاه الصحيح ${r2(avgMfeLoss)}% من مسافة وقف ${r2(avgStopDist)}% قبل انعكاسه.`,
      action: 'مرشح للقياس: خروج جزئي عند نصف الهدف يقطف المضاعف الصغير ويترك الذيل يتنفس',
      severity: 'warn',
      n: withExc.length,
      evidence,
    };
  }
  return {
    key: 'horizon',
    area: 'horizon',
    title: 'الأهداف والوقف متوافقان مع الحركة الفعلية',
    detail: `متوسط أقصى ارتفاع على الرابح ${r2(avgMfeWin)}% مقابل تحقق ${r2(avgWinGross ?? 0)}% — لا إهدار مقيس. راتب الفكرة الصحيحة قبل الخروج ${r2(ideaRightFirst)} من مسافة الوقف.`,
    action: 'لا تغيير على مضاعفات الهدف/الوقف',
    severity: 'info',
    n: withExc.length,
    evidence,
  };
}

/** جاهزية الحجب التنفيذي بالدليل — يقرأ تقرير walk-forward للبوابة نفسها */
function gateInsight(signals: MemSignal[], feePct: number): Insight {
  const samples: GateSample[] = signals
    .filter((s) => (s.status === 'win' || s.status === 'loss') && s.pnlPct !== undefined && s.exitTime !== undefined)
    .map((s) => ({ conf: s.conf, pnlPct: s.pnlPct!, exitTime: s.exitTime! }));
  const report = walkForwardGate(samples, feePct);
  const ready =
    report.passed.n >= 20 &&
    report.passed.netAvg !== null &&
    report.passed.netAvg > 0 &&
    report.passed.netAvg > (report.blocked.netAvg ?? -Infinity);
  const evidence = {
    passedN: report.passed.n,
    passedNetAvg: report.passed.netAvg === null ? null : r3(report.passed.netAvg),
    blockedN: report.blocked.n,
    blockedNetAvg: report.blocked.netAvg === null ? null : r3(report.blocked.netAvg),
    resolved: report.resolved,
  };
  if (ready) {
    return {
      key: 'gate-enforcement',
      area: 'gate',
      title: 'المسموح يتفوق صافياً — الحجب التنفيذي أصبح مبرراً بالدليل',
      detail: `مسموح البوابة ${report.passed.n} إشارة بمتوسط صافي +${r3(report.passed.netAvg ?? 0)}% مقابل محجوبها ${r3(report.blocked.netAvg ?? 0)}% — الشرط الذي اشترطته gate.ts للتفعيل تحقق.`,
      action: 'تفعيل التنفيذ الشرطي: تمرير الإشارات المسموحة فقط للمتابعة الفعلية',
      severity: 'good',
      n: report.resolved,
      evidence,
    };
  }
  return {
    key: 'gate-enforcement',
    area: 'gate',
    title: 'لا دليل بعد على تفوق المسموح — البوابة تظل قياساً',
    detail: `مسموح ${report.passed.n} إشارة بمتوسط صافي ${report.passed.netAvg === null ? '—' : r3(report.passed.netAvg) + '%'} · محجوب ${report.blocked.n} بمتوسط ${report.blocked.netAvg === null ? '—' : r3(report.blocked.netAvg) + '%'} — الحجب التنفيذي لا يُفعّل حتى ينقلب هذا الرقم بالدليل.`,
    action: 'الاستمرار بالقياس المضاد (كل إشارة تحمل حكمها لحظة التسجيل)',
    severity: 'info',
    n: report.resolved,
    evidence,
  };
}

// ---------- التوليد ----------

/**
 * استنتاج حالة الفهم من الذاكرة الخام — دالة نقية كاملة:
 * لا تلمس الملفات ولا الشبكة ولا الساعة. الطابع الزمني يضيفه المستدعي.
 */
export function deriveInsights(
  signals: MemSignal[],
  feePct: number
): Omit<InsightState, 'at'> {
  const resolved = signals.filter(
    (s) => (s.status === 'win' || s.status === 'loss') && s.pnlPct !== undefined
  );
  const wins = resolved.filter((s) => s.status === 'win');
  const losses = resolved.filter((s) => s.status === 'loss');

  const insights: Insight[] = [];
  const econ = economicsInsight(resolved, wins, losses, feePct);
  if (econ) insights.push(econ);
  insights.push(...calibrationInsights(resolved));
  insights.push(...coinInsights(resolved, feePct));
  const regime = regimeInsight(resolved, feePct);
  if (regime) insights.push(regime);
  const lossStruct = lossStructureInsight(resolved);
  if (lossStruct) insights.push(lossStruct);
  const horizon = horizonInsight(resolved);
  if (horizon) insights.push(horizon);
  insights.push(gateInsight(signals, feePct));

  insights.sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.key.localeCompare(b.key)
  );

  // الملخص: الجمل الافتتاحية لأسوأ الاستنتاجات ثم الأفضل — فقرة واحدة مقروءة
  const n = resolved.length;
  const acc = n > 0 ? wins.length / n : null;
  const top = insights.filter((i) => i.severity === 'critical' || i.severity === 'warn').slice(0, 2);
  const good = insights.filter((i) => i.severity === 'good').slice(0, 1);
  const sentences: string[] = [];
  sentences.push(
    acc !== null
      ? `من ${n} إشارة محسومة: الدقة ${pct(acc)}، والقراءة التفصيلية أدناه مشتقة آلياً من الأرقام لا من رأي.`
      : `الذاكرة لا تحتوي بعد إشارات محسومة كافية للاستنتاج — تتراكم في كل دورة جمع.`
  );
  for (const i of [...top, ...good]) sentences.push(`${i.title}: ${i.action}.`);
  if (sentences.length === 1) sentences.push('لا استنتاج حرج ولا إيجابي في هذه الدورة — كل المجالات ضمن المعتاد.');
  return { summary: sentences.join(' '), insights };
}

/**
 * الثقة المعايرة: احتمال النجاح المقيس لإشارة بثقة معلنة من السجل المحسوم قبله
 * (انكماش empirical-Bayes كما في gate.ts — الدلو الفارغ يعود للمعدل الأساسي).
 * تعيد null قبل اكتمال العينة الدنيا — فلا يُخترع رقم بلا دليل.
 * هذه القيمة تُسجل مع كل إشارة جديدة بجانب الثقة المعلنة (conf) — وستُقاس لاحقاً
 * هل المعايرة نفسها تصدق (معايرة المعايرة)، فتتحول إلى مدخل قرار عند اكتمال دليلها.
 */
export function measuredConfidence(
  samples: GateSample[],
  conf: number,
  feePct: number
): number | null {
  if (samples.length < GATE_MIN_RESOLVED) return null;
  const est = calibrateEv(samples, conf, feePct);
  if (!est.ready) return null;
  return Math.round(Math.max(0, Math.min(100, est.p * 100)));
}
