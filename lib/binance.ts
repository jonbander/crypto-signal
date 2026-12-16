import type { Candle } from './indicators';
import { realCandles } from './sources';

/**
 * جلب شموع السوق الحقيقية — سياسة صارمة بلا أي استثناء:
 *
 * النموذج يتعلم من قيم حقيقية مغلقة فقط. التنفيذ يتم عبر طبقة المصادر المشتركة
 * (lib/sources.ts): Binance الأصلي ← مرآته الرسمية binance.vision ← Bybit
 * (منصة حقيقية تعمل من عناوين خوادم التنفيذ الأمريكية التي يمنعها Binance).
 * عند فشل جميع المصادر يُرمى خطأ صريح (BINANCE_UNAVAILABLE) بدل توليد شموع
 * افتراضية أو محاكاة — فيتوقف التحديث والتعلم لحظة الانقطاع ولا تتلوث الذاكرة
 * أو الواجهة ببيانات مفبركة.
 */

const TTL_MS = 20_000;

type CacheEntry = { ts: number; candles: Candle[] };
const cache = new Map<string, CacheEntry>();

/**
 * شموع حقيقية مغلقة. يعيد هذا التابع بيانات حية أو يرمي خطأ —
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

  const { candles, source } = await realCandles(symbol, interval, { limit });

  // الشفافية الكاملة: عند اللجوء لمصدر بديل عن Binance يُسجَّل ذلك في سجل التنفيذ
  // ليكون سلوك البيانات في كل دورة قابلاً للتدقيق لاحقاً.
  if (source !== 'binance') {
    console.log(
      `[مصادر] ${symbol} ${interval}: استُخدم ${source} — Binance غير متاح من هذه البيئة`
    );
  }

  cache.set(key, { ts: Date.now(), candles });
  return candles;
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
