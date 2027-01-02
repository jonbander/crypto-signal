/**
 * تحليل استفادة من ترتيب الاستراتيجيات (صورة dr_chartmazn):
 * 1) إسناد الأداء للعامل المهيمن في كل إشارة — هل إشارات RSI/MACD المُهينة (المرتبة #1 أسوأ) هي فعلًا الأسوأ لدينا؟
 * 2) نزع مضاد: لو حذفنا RSI و/أو MACD من الدرجة الموزونة — ما كتاب الإشارات الباقي وأداؤه مقابل الكتاب الكامل؟
 * قرائي خالص على الذاكرة المخزنة — لا يعدل شيئًا.
 * تشغيل: npx tsx scripts/ablate.ts
 */
import { readFileSync } from 'node:fs';
import { BASE_WEIGHTS, effectiveWeights, learnCoin, weightedScore, type WeightKey } from '../lib/learning';
import type { MemSignal } from '../lib/memory';

const FEE = 0.2; // FEE_PCT في lib/memory.ts
const TH = 0.3; // BUY_TH في lib/engine.ts
const KEYS = Object.keys(BASE_WEIGHTS) as WeightKey[];

interface MemData { coins: Record<string, { signals: MemSignal[] }> }
const data: MemData = JSON.parse(readFileSync(new URL('../data/memory.json', import.meta.url), 'utf8'));

interface Row {
  key: string; n: number; wins: number; losses: number;
  acc: number | null; avgNet: number | null; pf: number | null; sumNet: number;
}
function summarize(key: string, sigs: MemSignal[]): Row {
  const settled = sigs.filter((s) => s.status !== 'open' && s.pnlPct !== undefined);
  const nets = settled.map((s) => (s.pnlPct ?? 0) - FEE);
  const gw = nets.filter((x) => x > 0).reduce((a, x) => a + x, 0);
  const gl = nets.filter((x) => x < 0).reduce((a, x) => a - x, 0);
  const wins = sigs.filter((s) => s.status === 'win').length;
  const losses = sigs.filter((s) => s.status === 'loss').length;
  const dec = wins + losses;
  const r3 = (x: number | null) => (x === null ? null : Number(x.toFixed(3)));
  return {
    key, n: settled.length, wins, losses,
    acc: dec ? Number((wins / dec).toFixed(3)) : null,
    avgNet: nets.length ? r3(nets.reduce((a, x) => a + x, 0) / nets.length) : null,
    pf: gl > 0 ? Number((gw / gl).toFixed(2)) : null,
    sumNet: Number(nets.reduce((a, x) => a + x, 0).toFixed(1)),
  };
}

const all: MemSignal[] = [];
const weightsByCoin = new Map<string, Record<WeightKey, number>>();
const adoptedByCoin = new Map<string, boolean>();
for (const [sym, c] of Object.entries(data.coins)) {
  const prof = learnCoin(sym, c.signals);
  weightsByCoin.set(sym, effectiveWeights(prof.multipliers));
  adoptedByCoin.set(sym, prof.adopted);
  all.push(...c.signals);
}

const full = summarize('الكتاب الكامل (محسوم)', all.filter((s) => s.status !== 'open'));

// 1) العامل المهيمن لكل إشارة (أكبر مساهمة موزونة مطلقة)
const dom = new Map<string, MemSignal[]>();
for (const s of all) {
  if (s.status === 'open' || !s.factors) continue;
  const w = weightsByCoin.get(s.symbol)!;
  let best: WeightKey = KEYS[0];
  let bestV = -1;
  for (const k of KEYS) {
    const v = Math.abs(w[k] * (s.factors[k] ?? 0));
    if (v > bestV) { bestV = v; best = k; }
  }
  const arr = dom.get(best) ?? [];
  arr.push(s);
  dom.set(best, arr);
}
const dominant = KEYS.map((k) => summarize(k, dom.get(k) ?? [])).filter((r) => r.n > 0)
  .sort((a, b) => b.n - a.n);

// 2) نزع مضاد: حذف عوامل من الدرجة وإعادة تطبيق العتبة على الاتجاه نفسه
function ablate(name: string, drop: WeightKey[]) {
  const keep: MemSignal[] = [];
  const dropArr: MemSignal[] = [];
  for (const s of all) {
    if (s.status === 'open' || !s.factors) continue;
    const w = { ...weightsByCoin.get(s.symbol)! };
    for (const k of drop) w[k] = 0;
    const sc = weightedScore(s.factors, w);
    const dir = s.action === 'BUY' ? 1 : -1;
    if (Math.abs(sc) >= TH && Math.sign(sc) === dir) keep.push(s);
    else dropArr.push(s);
  }
  return { name, keep: summarize(name + ' — الباقي', keep), drop: summarize(name + ' — المُسقَط', dropArr) };
}

const ablations = [
  ablate('بدون RSI', ['rsi']),
  ablate('بدون MACD', ['macd']),
  ablate('بدون RSI+MACD معاً', ['rsi', 'macd']),
];

// 3) معلومات الأوزان
const weights = Object.fromEntries([...weightsByCoin.entries()].map(([s, w]) => [s, w]));
const adopted = Object.fromEntries([...adoptedByCoin.entries()]);

console.log(JSON.stringify({ total: all.length, full, dominant, ablations, weights, adopted }, null, 1));
