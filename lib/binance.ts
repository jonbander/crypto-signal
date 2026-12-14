import type { Candle } from './indicators';

export type Source = 'live' | 'sim';

const BASES = ['https://api.binance.com', 'https://data-api.binance.vision'];
const TTL_MS = 20_000;

type CacheEntry = { ts: number; candles: Candle[]; source: Source };
const cache = new Map<string, CacheEntry>();

export let currentSource: Source = 'live';

async function fetchJson(url: string, timeoutMs = 6000): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchKlinesLive(
  symbol: string,
  interval: string,
  limit: number
): Promise<Candle[] | null> {
  for (const base of BASES) {
    try {
      const raw = await fetchJson(
        `${base}/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`
      );
      if (!Array.isArray(raw)) continue;
      const candles: Candle[] = raw.map((r: unknown) => {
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
      if (candles.length > 0) {
        currentSource = 'live';
        return candles;
      }
    } catch {
      // جرب القاعدة التالية
    }
  }
  return null;
}

// ---------- محاكاة واقعية عند تعذّر الاتصال ----------

const SIM_BASE: Record<string, number> = {
  BTCUSDT: 96000, ETHUSDT: 3400, BNBUSDT: 690, SOLUSDT: 190,
  XRPUSDT: 2.2, ADAUSDT: 0.95, DOGEUSDT: 0.32, TRXUSDT: 0.24,
};
const SIM_VOL: Record<string, number> = {
  BTCUSDT: 0.004, ETHUSDT: 0.006, BNBUSDT: 0.006, SOLUSDT: 0.009,
  XRPUSDT: 0.009, ADAUSDT: 0.009, DOGEUSDT: 0.011, TRXUSDT: 0.006,
};

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const INTERVAL_MS: Record<string, number> = {
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

function simulate(symbol: string, interval: string, limit: number): Candle[] {
  const step = INTERVAL_MS[interval] ?? 900_000;
  const now = Date.now();
  const bucket = Math.floor(now / step);
  // بذرة ثابتة خلال عمر الشمعة الحالية حتى تبقى البيانات متسقة بين الطلبات
  const rnd = mulberry32(hashStr(symbol + interval) + bucket);
  const base = SIM_BASE[symbol] ?? 100;
  const vol = SIM_VOL[symbol] ?? 0.006;
  const candles: Candle[] = [];
  let price = base * (0.96 + rnd() * 0.08);
  // موجة اتجاه ممتدة (مثل السوق الحقيقي)
  let drift = (rnd() - 0.5) * vol * 0.6;
  const startT = (bucket - limit + 1) * step;
  for (let i = 0; i < limit; i++) {
    if (i % 30 === 0) drift = (rnd() - 0.5) * vol * 0.7;
    const move = (rnd() - 0.5) * 2 * vol + drift;
    const o = price;
    const c = Math.max(0.00001, o * (1 + move));
    const h = Math.max(o, c) * (1 + rnd() * vol * 0.5);
    const l = Math.min(o, c) * (1 - rnd() * vol * 0.5);
    const v = (0.5 + rnd() * 1.5) * (1 + Math.abs(move) * 40);
    candles.push({ t: startT + i * step, o, h, l, c, v: Math.round(v * 1000) });
    price = c;
  }
  return candles;
}

/** شموع عملة معينة + مصدر البيانات (حقيقي/محاكاة) */
export async function getKlines(
  symbol: string,
  interval: string,
  limit: number
): Promise<{ candles: Candle[]; source: Source }> {
  const key = `${symbol}:${interval}:${limit}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < TTL_MS) return { candles: hit.candles, source: hit.source };

  const live = await fetchKlinesLive(symbol, interval, limit);
  let candles: Candle[];
  let source: Source;
  if (live) {
    candles = live;
    source = 'live';
  } else {
    candles = simulate(symbol, interval, limit);
    source = 'sim';
    currentSource = 'sim';
  }
  cache.set(key, { ts: Date.now(), candles, source });
  return { candles, source };
}

/** سعر حالي + تغيّر 24 ساعة + حجم مشتق من الشموع نفسها */
export function marketSummary(candles: Candle[]) {
  const n = candles.length;
  const last = candles[n - 1];
  const day = Math.min(96, n - 1);
  const ref = candles[n - 1 - day]?.c ?? last.c;
  const change24h = ref !== 0 ? ((last.c - ref) / ref) * 100 : 0;
  let vol24h = 0;
  for (let i = n - day; i < n; i++) vol24h += candles[i]?.v ?? 0;
  return { price: last.c, change24h, vol24h, time: last.t };
}
