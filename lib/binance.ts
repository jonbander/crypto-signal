import type { Candle } from './indicators';

/**
 * جلب شموع Binance الحقيقية فقط — سياسة صارمة بلا أي استثناء:
 *
 * النموذج يتعلم من قيم حقيقية مغلقة فقط. عند تعذر الاتصال بكلا المصدرين
 * يُرمى خطأ صريح (BINANCE_UNAVAILABLE) بدل توليد شموع افتراضية أو محاكاة —
 * فيتوقف التحديث والتعلم لحظة الانقطاع ولا تتلوث الذاكرة أو الواجهة ببيانات مفبركة.
 */

const BASES = ['https://api.binance.com', 'https://data-api.binance.vision'];
const TTL_MS = 20_000;

type CacheEntry = { ts: number; candles: Candle[] };
const cache = new Map<string, CacheEntry>();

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

/**
 * شموع حقيقية مغلقة من Binance. يعيد هذا التابع بيانات حية أو يرمي خطأ —
 * لا يعود أبداً ببيانات مُصنّعة أو افتراضية.
 */
export async function getKlines(
  symbol: string,
  interval: string,
  limit: number
): Promise<Candle[]> {
  const key = `${symbol}:${interval}:${limit}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < TTL_MS) return hit.candles;

  const errors: string[] = [];
  for (const base of BASES) {
    try {
      const raw = await fetchJson(
        `${base}/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`
      );
      if (!Array.isArray(raw)) {
        errors.push(`${base}: رد غير متوقع`);
        continue;
      }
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
      if (candles.length === 0) {
        errors.push(`${base}: رد فارغ`);
        continue;
      }
      cache.set(key, { ts: Date.now(), candles });
      return candles;
    } catch (e) {
      errors.push(`${base}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error(
    `BINANCE_UNAVAILABLE: تعذر جلب شموع ${symbol} (${interval}) من كلا المصدرين — ` +
      `${errors.join(' | ')}. النموذج يقبل القيم الحقيقية فقط ولن تُولَّد شموع بديلة.`
  );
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
