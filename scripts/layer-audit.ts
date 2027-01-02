/**
 * فحص الجدوى لكل طبقة — layer-audit
 * المبدأ المعتمد (توجيه المستخدم): «ليست الغاية تكديس طبقات، بل الوصول إلى الطبقات
 * التي مفيدة فعلًا، فتجتمع الطبقات المجرَّبة عند إصدار القرار».
 *
 * لكل طبقة من الطبقات الست (rsi/macd/ema/trend/bb/roc) نِقيس:
 *  1) الهيمنة: كم كتابًا محسومًا كانت هذه الطبقة أكبر مساهمة موزونة فيها؟
 *     وأداء الكتب حين تهيمن الطبقة مقابل الكتب حين لا تهيمن.
 *  2) نزع مضاد: حذف الطبقة من الدرجة الموزونة وإعادة تطبيق عتبة 0.30 على الاتجاه
 *     نفسه — الباقي/المسقوط/انقلابات الاتجاه — ثم حكم آلي:
 *       صامتة        = حذفها لا يغيّر أي كتاب (صفر مسقوط وصفر انقلاب)
 *       نزعها لا يضر = دقة الباقي والصافي ≥ الكتاب الكامل معًا
 *       نزعها مختلط  = تحسّن أحدهما دون الآخر
 *       نزعها يضر    = الدقة والصافي يتراجعان معًا → الطبقة تكسب مكانها
 *  3) إسناد الإنتاج (نفس منطق attribute في lib/learning): موافقات الطبقة
 *     للاتجاه الصحيح ضد الخاطئة (|score|>=0.15) ونسبة الموثوقية rel.
 *  4) اختبار «اجتماع الطبقات»: الدقة والصافي حسب عدد الطبقات الموافقة لاتجاه
 *     الإشارة (0..6) + الإجماع الكامل — هل اجتماع الطبقات يرفع الجودة فعلًا؟
 *  5) كتب الطبقات: الكتب التي لم تكن لتولد إلا لأن الطبقة دفعت الدرجة فوق العتبة.
 *  6) ظل نزع MACD: من يهيمن على الكتاب الباقي بعد تصفير وزن MACD؟
 *  7) اتفاق الإشارات بين الأزواج: هل الطبقات أصوات مستقلة أم صوت واحد؟
 *
 * قراءة خالصة على الذاكرة المخزنة — لا يعدل شيئًا.
 * تشغيل: npx tsx scripts/layer-audit.ts
 */
import { readFileSync } from 'node:fs';
import {
  BASE_WEIGHTS, effectiveWeights, learnCoin, weightedScore, attribute,
  type WeightKey,
} from '../lib/learning';
import type { MemSignal } from '../lib/memory';

const FEE = 0.2; // FEE_PCT في lib/memory.ts
const TH = 0.3; // BUY_TH في lib/engine.ts
const KEYS = Object.keys(BASE_WEIGHTS) as WeightKey[];
const LABELS: Record<WeightKey, string> = {
  rsi: 'القوة النسبية RSI',
  macd: 'MACD',
  ema: 'تقاطع EMA9/21',
  trend: 'متوسط 50 (الاتجاه)',
  bb: 'بولينجر',
  roc: 'الزخم (10 شموع)',
};

interface MemData { coins: Record<string, { signals: MemSignal[] }> }
const data: MemData = JSON.parse(readFileSync(new URL('../data/memory.json', import.meta.url), 'utf8'));

interface Row {
  key: string; n: number; wins: number; losses: number;
  acc: number | null; avgNet: number | null; pf: number | null; sumNet: number;
}
function summarize(key: string, sigs: MemSignal[]): Row {
  const st = sigs.filter((s) => s.status !== 'open' && s.pnlPct !== undefined);
  const nets = st.map((s) => (s.pnlPct ?? 0) - FEE);
  const gw = nets.filter((x) => x > 0).reduce((a, x) => a + x, 0);
  const gl = nets.filter((x) => x < 0).reduce((a, x) => a - x, 0);
  const wins = sigs.filter((s) => s.status === 'win').length;
  const losses = sigs.filter((s) => s.status === 'loss').length;
  const dec = wins + losses;
  const r3 = (x: number | null) => (x === null ? null : Number(x.toFixed(3)));
  return {
    key, n: st.length, wins, losses,
    acc: dec ? Number((wins / dec).toFixed(3)) : null,
    avgNet: nets.length ? r3(nets.reduce((a, x) => a + x, 0) / nets.length) : null,
    pf: gl > 0 ? Number((gw / gl).toFixed(2)) : null,
    sumNet: Number(nets.reduce((a, x) => a + x, 0).toFixed(1)),
  };
}

/** اتجاه السوق الصحيح من نتيجة الإشارة: +1 كان الإشارة صحيحة، -1 خاطئة، 0 غير محسوم */
function outcome(s: MemSignal): 1 | -1 | 0 {
  const dir = s.action === 'BUY' ? 1 : -1;
  if (s.status === 'win') return 1;
  if (s.status === 'loss') return -1;
  if (s.status === 'neutral' && s.pnlPct !== undefined) {
    if (Math.abs(s.pnlPct) < 0.1) return 0;
    return s.pnlPct > 0 ? 1 : -1;
  }
  return 0;
}

const all: MemSignal[] = [];
const weightsByCoin = new Map<string, Record<WeightKey, number>>();
for (const [sym, c] of Object.entries(data.coins)) {
  weightsByCoin.set(sym, effectiveWeights(learnCoin(sym, c.signals).multipliers));
  all.push(...c.signals);
}
const settled = all.filter((s) => s.status !== 'open' && s.factors);
const full = summarize('الكتاب الكامل', settled);

// 1) الهيمنة لكل طبقة + الأداء حين تهيمن مقابل حين لا تهيمن
const dom = new Map<WeightKey, MemSignal[]>();
const nonDom: MemSignal[] = [];
for (const s of settled) {
  const w = weightsByCoin.get(s.symbol)!;
  let best: WeightKey = KEYS[0];
  let bestV = -1;
  for (const k of KEYS) {
    const v = Math.abs(w[k] * (s.factors![k] ?? 0));
    if (v > bestV) { bestV = v; best = k; }
  }
  const arr = dom.get(best) ?? [];
  arr.push(s);
  dom.set(best, arr);
  nonDom.push(s);
}

// 2) إسناد الإنتاج — نفس منطق attribute في حلقة التعلم
const { rel, aligned, against } = attribute(settled);

// 3) نزع مضاد لكل طبقة من الطبقات الست + الحكم الآلي
const keepSigs = new Map<WeightKey, MemSignal[]>();
function ablateLayer(k: WeightKey) {
  const keep: MemSignal[] = [];
  const drop: MemSignal[] = [];
  let flips = 0;
  for (const s of settled) {
    const w = { ...weightsByCoin.get(s.symbol)! };
    w[k] = 0;
    const sc = weightedScore(s.factors!, w);
    const dir = s.action === 'BUY' ? 1 : -1;
    if (Math.abs(sc) >= TH && Math.sign(sc) === dir) keep.push(s);
    else {
      drop.push(s);
      if (Math.abs(sc) >= TH && Math.sign(sc) === -dir) flips++;
    }
  }
  const keepRow = summarize('keep', keep);
  const dropRow = summarize('drop', drop);
  const silent = keep.length === settled.length && flips === 0;
  keepSigs.set(k, keep);
  const accUp = keepRow.acc !== null && full.acc !== null && keepRow.acc >= full.acc;
  const netUp = keepRow.avgNet !== null && full.avgNet !== null && keepRow.avgNet >= full.avgNet;
  const verdict = silent
    ? 'صامتة: حذفها لا يغيّر أي كتاب — مرشّحة للسحب من إصدار القرار'
    : accUp && netUp
      ? 'نزعها لا يضر: دقة الباقي وصافيه ≥ الكتاب الكامل — تحت الفحص'
      : accUp || netUp
        ? 'نزعها مختلط: تحسّن أحدهما دون الآخر — تحت الفحص'
        : 'نزعها يضر: الدقة والصافي يتراجعان معًا — تبقى في القرار';
  return { layer: k, keep: keepRow, drop: dropRow, flips, verdict };
}
const ablations = KEYS.map(ablateLayer);

// 4) اختبار اجتماع الطبقات: الدقة حسب عدد الطبقات الموافقة لاتجاه الإشارة
function agreeingCount(s: MemSignal): number {
  const dir = s.action === 'BUY' ? 1 : -1;
  let c = 0;
  for (const k of KEYS) {
    const v = s.factors![k] ?? 0;
    if (isFinite(v) && Math.abs(v) >= 0.15 && Math.sign(v) === dir) c++;
  }
  return c;
}
const buckets: { agree: number; n: number; acc: number | null; avgNet: number | null; pf: number | null; sumNet: number }[] = [];
const byAgree = new Map<number, MemSignal[]>();
for (const s of settled) {
  const c = agreeingCount(s);
  const arr = byAgree.get(c) ?? [];
  arr.push(s);
  byAgree.set(c, arr);
}
for (const c of [...byAgree.keys()].sort((a, b) => a - b)) {
  const r = summarize(`agree=${c}`, byAgree.get(c)!);
  buckets.push({ agree: c, n: r.n, acc: r.acc, avgNet: r.avgNet, pf: r.pf, sumNet: r.sumNet });
}
// الإجماع الكامل: كل طبقة نشطة (|score|>=0.15) موافقة للاتجاه
const consensus = settled.filter((s) => {
  const dir = s.action === 'BUY' ? 1 : -1;
  return KEYS.every((k) => {
    const v = s.factors![k] ?? 0;
    return !isFinite(v) || Math.abs(v) < 0.15 || Math.sign(v) === dir;
  });
});
const consensusRow = summarize('إجماع كامل', consensus);

// 5) كتب الطبقات: الكتب التي لم تكن لتولد إلا لأن الطبقة دفعت الدرجة فوق العتبة —
//    جودتها هي القيمة المضافة الحقيقية للطبقة (مقسومة على أثر الوسم الأصلي)
const layerBooks: Record<string, unknown> = {};
for (const ab of ablations) {
  layerBooks[ab.layer] = { n: ab.drop.n, acc: ab.drop.acc, avgNet: ab.drop.avgNet };
}
layerBooks.note =
  'كتب الطبقة = الكتب التي وليت فقط لأن الطبقة دفعت الدرجة فوق العتبة — جودتها هي القيمة المضافة الحقيقية للطبقة';

// 6) ظل نزع MACD: الكتاب الباقي بعد تصفير وزن MACD — من يهيمن على الناجين حينها؟
{
  const survivors = keepSigs.get('macd') ?? [];
  const shadowDom: Partial<Record<WeightKey, number>> = {};
  for (const s of survivors) {
    const w = weightsByCoin.get(s.symbol)!;
    let best: WeightKey = KEYS[0];
    let bestV = -1;
    for (const k of KEYS) {
      const wk = k === 'macd' ? 0 : w[k];
      const v = Math.abs(wk * (s.factors![k] ?? 0));
      if (v > bestV) { bestV = v; best = k; }
    }
    shadowDom[best] = (shadowDom[best] ?? 0) + 1;
  }
  const shadowRow = summarize('ظل نزع MACD', survivors);
  var shadowBookNoMacd = {
    survivors: shadowRow.n,
    acc: shadowRow.acc,
    dominatedBy: shadowDom,
    note: 'الكتاب الباقي بعد نزع MACD — الهيمنة تنتقل إلى الطبقات المتبقية',
  };
}

// 7) اتفاق الإشارات بين الطبقات: لأي زوج — ضمن الكتب النشطة في الطبقتين معًا
//    (|score|>=0.15) — ما نسبة تطابق اتجاههما؟ قرب 1 = صوت واحد لا طبقتان
const active15 = (v: number | undefined) =>
  v !== undefined && isFinite(v) && Math.abs(v) >= 0.15;
const signAgreement: Record<string, number> = {};
for (let i = 0; i < KEYS.length; i++) {
  for (let j = i + 1; j < KEYS.length; j++) {
    const a = KEYS[i];
    const b = KEYS[j];
    let agree = 0;
    let tot = 0;
    for (const s of settled) {
      const va = s.factors![a] ?? 0;
      const vb = s.factors![b] ?? 0;
      if (!active15(va) || !active15(vb)) continue;
      tot++;
      if (Math.sign(va) === Math.sign(vb)) agree++;
    }
    signAgreement[`${a}~${b}`] = tot ? Number((agree / tot).toFixed(3)) : 1;
  }
}

// تجميع النتيجة
const layers = KEYS.map((k) => {
  const ab = ablations.find((a) => a.layer === k)!;
  return {
    key: k,
    label: LABELS[k],
    baseWeight: BASE_WEIGHTS[k],
    dominance: summarize(k, dom.get(k) ?? []),
    nonDominant: summarize(k + ' (غير مهيمنة)', nonDom.filter((s) => (dom.get(k) ?? []).indexOf(s) === -1)),
    removal: { keep: ab.keep, drop: ab.drop, flips: ab.flips, verdict: ab.verdict },
    attribution: { aligned: aligned[k], against: against[k], rel: rel[k] ?? 0 },
  };
}).sort((a, b) => b.dominance.n - a.dominance.n);

console.log(JSON.stringify({
  generatedAt: new Date().toISOString(),
  note: 'لقطات فحص الجدوى لكل طبقة — قراءة خالصة على ' + settled.length + ' كتاباً محسوماً (scripts/layer-audit.ts)',
  universe: { signals: all.length, settled: settled.length, coins: Object.keys(data.coins).length },
  baseWeights: BASE_WEIGHTS,
  full,
  layers,
  agreement: { buckets, consensus: { n: consensusRow.n, acc: consensusRow.acc, avgNet: consensusRow.avgNet, pf: consensusRow.pf } },
  shadowBookNoMacd,
  layerBooks,
  signAgreement,
}, null, 1));
