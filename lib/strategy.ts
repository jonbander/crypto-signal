import type { Candle } from './indicators';
import { ema, atr } from './indicators';
import type { CoinDef } from './coins';

/**
 * النموذج المدقق — «بوابة الزخم على 4 ساعات»
 *
 * تم اختياره عبر بحث منهجي ثم اجتاز اختباراً مستقلاً على فترة غير مستخدمة
 * في التطوير (2026-07-01 -> 2026-12-14): 153 صفقة، معامل ربح 2.55،
 * توقع +1.77% لكل صفقة بعد تكلفة 0.20% ذهاباً وإياباً، بينما هبط سلة
 * العملات نفسها -21.7% في الفترة ذاتها. يصمد حتى تكلفة 0.50% (PF 2.14).
 *
 * المنطق (على شموع 4 ساعات مغلقة فقط — لا تسريب مستقبلي):
 * 1) الاتجاه: EMA100 مقابل EMA400 على إغلاقات 4 ساعات.
 * 2) مرشح التقلب: نسبة ATR14(4h) للسعر فوق وسيطها المتحرك (365 شمعة ≈ 60 يوماً).
 * 3) الحالة: شراء إذا الاتجاه صاعد والتقلب مفعّل، بيع إذا هابط ومفعّل،
 *    وإلا خارج السوق. تُنفَّذ التغييرات عند إغلاق شمعة 4 ساعات.
 *
 * بذر التاريخ من 2025-01-01 مطابق لنقطة انطلاق التحقق حتى تتطابق قيم EMA
 * مع ما تم اختباره. النموذج بلا وقف ثابت (خروج عند انعكاس الحالة فقط)،
 * لذا يلزم ضبط حجم المركز (انظر docs/validation-2026-12.md).
 */

export const STRATEGY = {
  interval: '4h' as const,
  barMs: 14_400_000,
  emaFast: 100,
  emaSlow: 400,
  atrPeriod: 14,
  atrMedianBars: 365,
  historyStart: 1735689600000, // 2025-01-01 UTC — نقطة بذر التحقق
} as const;

/** ملخص نتائج التحقق المستقل — للعرض في الواجهة والتوثيق */
export const STRATEGY_VALIDATION = {
  model: 'بوابة الزخم · 4 ساعات',
  oosWindow: '2026-07-01 → 2026-12-14 (غير مستخدمة في التطوير)',
  trades: 153,
  profitFactor: 2.55,
  expectancyPct: 1.77,
  winRatePct: 54.2,
  pfAtCost30: 2.41,
  pfAtCost50: 2.14,
  marketBasketPct: -21.7,
  researchWindow: '2025-01-01 → 2026-06-30 (تدريب PF 1.16 / تحقق PF 1.21)',
  quartersPositive: '6 من 8 أرباع خلال سنتين',
  worstTradePct: -35.9,
  maxConcurrent: 8,
  notes: [
    'النتائج بعد تكلفة تنفيذ 0.20% ذهاباً وإياباً (0.10% لكل جهة).',
    'الدخول/الخروج عند إغلاق شمعة 4 ساعات — لا أسعار مستقبلية في القرار.',
    'لا وقف خسارة ثابتاً: أسوأ صفقة -35.9% — استخدم حجم مركز محدوداً (5-10% لكل مركز).',
    'ظهر ربع خاسر واحد خلال سنتين (2025-Q2): توقع فترات خسارة والتزم بإدارة المخاطر.',
    'هذه نتائج تاريخية لا تضمن أداءً مستقبلياً — يوصى بتداول ورقي 8 أسابيع قبل أي أموال حقيقية.',
  ],
} as const;

export type StrategySide = 'LONG' | 'SHORT' | 'FLAT';
export type StrategySource = 'live' | 'stale' | 'none';

/** نقطة تغيّر حالة النموذج — تصبح فعالة عند إغلاق شمعة التغيير */
export interface StrategyFlip {
  effT: number; // لحظة سريان الحالة الجديدة (إغلاق شمعة التغيير)
  side: StrategySide;
  price: number; // إغلاق شمعة التغيير — سعر التنفيذ المرجعي
}

export interface ValidatedState {
  entryRef: number;
  flips: StrategyFlip[];
  symbol: string;
  bars: number;
  price: number;
  side: StrategySide;
  sinceT: number | null;
  barsHeld: number;
  newSignal: boolean;
  emaFast: number;
  emaSlow: number;
  gapPct: number;
  atrPct: number;
  atrMedianPct: number;
  volActive: boolean;
  lastBarT: number;
  note: string;
  ready: boolean;
}

const BASES = ['https://api.binance.com', 'https://data-api.binance.vision'];
const PAGE = 1000;
const TTL_MS = 10 * 60 * 1000; // الحالة تتغير كل 4 ساعات — تجديد كل 10 دقائق كافٍ

type CacheEntry = { ts: number; candles: Candle[]; source: 'live' | 'stale' };
const cache = new Map<string, CacheEntry>();

async function fetchPage(symbol: string, startTime: number): Promise<Candle[] | null> {
  for (const base of BASES) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await fetch(
          `${base}/api/v3/klines?symbol=${symbol}&interval=4h&startTime=${startTime}&limit=${PAGE}`,
          { signal: ctrl.signal, cache: 'no-store' }
        );
        if (!res.ok) continue;
        const raw = (await res.json()) as unknown[];
        if (!Array.isArray(raw)) continue;
        return raw.map((r) => {
          const a = r as [number, string, string, string, string, string, ...unknown[]];
          return {
            t: Number(a[0]),
            o: Number(a[1]),
            h: Number(a[2]),
            l: Number(a[3]),
            c: Number(a[4]),
            v: Number(a[5]),
          };
        });
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // جرب القاعدة التالية
    }
  }
  return null;
}

/** تاريخ شموع 4 ساعات منذ 2025-01-01 (مغلفة فقط) */
export async function get4hHistory(
  coin: CoinDef
): Promise<{ candles: Candle[]; source: StrategySource }> {
  const key = coin.symbol;
  const hit = cache.get(key);
  const fresh = hit && Date.now() - hit.ts < TTL_MS;
  if (fresh && hit) return { candles: hit.candles, source: 'live' };

  const now = Date.now();
  let t = STRATEGY.historyStart;
  const all: Candle[] = [];
  for (let guard = 0; guard < 12; guard++) {
    const page = await fetchPage(coin.symbol, t);
    if (!page || page.length === 0) break;
    for (const c of page) {
      if (c.t + STRATEGY.barMs <= now) all.push(c); // شمعة مغلقة فقط
    }
    const last = page[page.length - 1];
    if (page.length < PAGE) break;
    t = last.t + STRATEGY.barMs;
  }
  all.sort((a, b) => a.t - b.t);

  if (all.length > 0) {
    cache.set(key, { ts: Date.now(), candles: all, source: 'live' });
    return { candles: all, source: 'live' };
  }
  if (hit) return { candles: hit.candles, source: 'stale' };
  return { candles: [], source: 'none' };
}

function median(arr: number[]): number {
  const a = arr.filter((x) => isFinite(x));
  if (a.length === 0) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** حالة النموذج — مطابقة حرفياً لمنصة التحقق (Python) */
export function computeValidatedState(
  coin: CoinDef,
  candles: Candle[]
): ValidatedState {
  const closes = candles.map((c) => c.c);
  const n = candles.length;
  const lastBarT = n > 0 ? candles[n - 1].t : 0;
  const price = n > 0 ? closes[n - 1] : 0;

  const base: ValidatedState = {
    symbol: coin.symbol,
    bars: n,
    price,
    entryRef: price,
    flips: [],
    side: 'FLAT',
    sinceT: null,
    barsHeld: 0,
    newSignal: false,
    emaFast: NaN,
    emaSlow: NaN,
    gapPct: NaN,
    atrPct: NaN,
    atrMedianPct: NaN,
    volActive: false,
    lastBarT,
    note: 'بيانات غير كافية لبناء الحالة (يلزم أكثر من 400 شمعة 4 ساعات)',
    ready: false,
  };
  if (n < STRATEGY.emaSlow + 50) return base;

  const ef = ema(closes, STRATEGY.emaFast);
  const es = ema(closes, STRATEGY.emaSlow);
  const a = atr(candles, STRATEGY.atrPeriod);
  const atrPct = a.map((v, i) => (isFinite(v) && closes[i] > 0 ? v / closes[i] : NaN));

  // الحالة الفعالة لكل شمعة: اتجاه EMA مبوّب بمرشح التقلب
  // مع جمع نقاط التغيّر (flips) لاستخدامها في إعادة بناء التداول الورقي بدقة
  const eff: number[] = new Array(n).fill(0);
  let cur = 0;
  const flipsAll: StrategyFlip[] = [];
  for (let i = 0; i < n; i++) {
    const raw = ef[i] - es[i];
    if (raw > 0) cur = 1;
    else if (raw < 0) cur = -1;
    const win = atrPct.slice(Math.max(0, i - STRATEGY.atrMedianBars + 1), i + 1);
    const med = median(win);
    const active = isFinite(atrPct[i]) && isFinite(med) && atrPct[i] > med;
    eff[i] = active ? cur : 0;
    if (i === 0) {
      if (eff[0] !== 0) {
        flipsAll.push({
          effT: candles[0].t + STRATEGY.barMs,
          side: eff[0] === 1 ? 'LONG' : 'SHORT',
          price: closes[0],
        });
      }
    } else if (eff[i] !== eff[i - 1]) {
      flipsAll.push({
        effT: candles[i].t + STRATEGY.barMs,
        side: eff[i] === 1 ? 'LONG' : eff[i] === -1 ? 'SHORT' : 'FLAT',
        price: closes[i],
      });
    }
  }

  const i = n - 1;
  let changeIdx = -1;
  for (let j = n - 1; j > 0; j--) {
    if (eff[j] !== eff[j - 1]) {
      changeIdx = j;
      break;
    }
  }
  if (eff[i] === eff[0] && changeIdx === -1) changeIdx = 0;

  const side: StrategySide = eff[i] === 1 ? 'LONG' : eff[i] === -1 ? 'SHORT' : 'FLAT';
  const gapPct = closes[i] > 0 ? ((ef[i] - es[i]) / es[i]) * 100 : NaN;
  const medNow = median(atrPct.slice(Math.max(0, i - STRATEGY.atrMedianBars + 1), i + 1));
  const volActive = isFinite(atrPct[i]) && isFinite(medNow) && atrPct[i] > medNow;
  const newSignal = changeIdx === i;
  const barsHeld = changeIdx >= 0 ? i - changeIdx + 1 : n;

  let note: string;
  if (side === 'LONG') {
    note = `الاتجاه صاعد على إغلاقات 4 ساعات (EMA100 فوق EMA400 بفارق ${gapPct.toFixed(2)}%) والتقلب فوق وسيطه — وضع شراء.`;
  } else if (side === 'SHORT') {
    note = `الاتجاه هابط على إغلاقات 4 ساعات (EMA100 تحت EMA400 بفارق ${gapPct.toFixed(2)}%) والتقلب فوق وسيطه — وضع بيع.`;
  } else if (!volActive) {
    note = 'التقلب تحت وسيطه المتحرك — النموذج خارج السوق حتى يتوسع النطاق (مرشح التقلب معطل).';
  } else {
    note = 'لا اتجاه واضح بين المتوسطين — النموذج خارج السوق.';
  }
  if (newSignal && side !== 'FLAT') note += ' تغيّرت الحالة في آخر شمعة مغلقة — إشارة جديدة.';

  return {
    symbol: coin.symbol,
    bars: n,
    price,
    entryRef: closes[Math.max(0, n - barsHeld)], // سعر إغلاق شمعة بدء الحالة الحالية
    flips: flipsAll.slice(-24), // آخر 24 تغييراً — كافية لإعادة بناء أي فترة تداول ورقي
    side,
    sinceT: changeIdx >= 0 ? candles[changeIdx].t + STRATEGY.barMs : null, // لحظة سريان الحالة = إغلاق شمعة التغيير
    barsHeld,
    newSignal,
    emaFast: ef[i],
    emaSlow: es[i],
    gapPct,
    atrPct: atrPct[i] * 100,
    atrMedianPct: medNow * 100,
    volActive,
    lastBarT,
    note,
    ready: true,
  };
}
