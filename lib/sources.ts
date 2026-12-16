import type { Candle } from './indicators';

/**
 * طبقة مصادر الشموع الحقيقية — سياسة صارمة بلا أي استثناء:
 *
 * النموذج يتعلم من قيم حقيقية مغلقة فقط، ولا تُولَّد شموع افتراضية أو محاكاة أبداً.
 *
 * لماذا عدة مصادر؟ خوادم التنفيذ الآلي (GitHub Actions) تخرج من عناوين أمريكية
 * يمنعها Binance جغرافياً (HTTP 451 — restricted location)، بينما يبقى وصول
 * المستخدم المباشر متاحاً. لذا تُجرَّب المصادر بالترتيب:
 *   1) api.binance.com        — Binance الأصلي (المصدر المرجعي للنموذج المدقق)
 *   2) data-api.binance.vision — مرآة Binance الرسمية للبيانات العامة فقط
 *   3) api.bybit.com           — منصة رئيسية حقيقية (شموع مغلقة فعلية) تعمل من
 *                                عناوين مراكز البيانات الأمريكية
 * وعند فشل جميع المصادر يُرمى خطأ صريح (BINANCE_UNAVAILABLE) فتتوقف الدورة
 * ولا تُلوَّث الذاكرة أو الواجهة بأي قيمة مُصنّعة.
 *
 * التشخيص: متغير البيئة MARKET_SOURCES يفرض ترتيباً محدداً (مثال: MARKET_SOURCES=bybit)
 * لاختبار بيئة تنفيذ معينة بمعزل عن Binance.
 */

export interface KlineSource {
  name: string;
  /** آخر limit شمعة متاحة (تصاعدياً حسب وقت الفتح) */
  recent(symbol: string, interval: string, limit: number): Promise<Candle[]>;
  /** كل الشموع المتاحة من startMs فصاعداً (تصاعدياً) بترقيم صفحات داخلي */
  history(symbol: string, interval: string, startMs: number): Promise<Candle[]>;
}

const BAR_MS: Record<string, number> = {
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
};

async function fetchJson(url: string, timeoutMs = 8000): Promise<unknown> {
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

/** تحليل رد Binance/المرآة الرسمية — نفس البنية تماماً */
function parseBinanceKlines(raw: unknown): Candle[] {
  if (!Array.isArray(raw)) throw new Error('رد غير متوقع');
  return raw.map((r: unknown) => {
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
}

function binanceLike(name: string, base: string): KlineSource {
  return {
    name,
    async recent(symbol, interval, limit) {
      const raw = await fetchJson(
        `${base}/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`
      );
      return parseBinanceKlines(raw);
    },
    async history(symbol, interval, startMs) {
      const bar = BAR_MS[interval] ?? 3_600_000;
      const all: Candle[] = [];
      let t = startMs;
      for (let guard = 0; guard < 15 && t < Date.now(); guard++) {
        const page = parseBinanceKlines(
          await fetchJson(
            `${base}/api/v3/klines?symbol=${symbol}&interval=${interval}&startTime=${t}&limit=1000`
          )
        );
        if (page.length === 0) break;
        all.push(...page);
        if (page.length < 1000) break;
        t = page[page.length - 1].t + bar;
      }
      return all;
    },
  };
}

/** تحليل رد Bybit v5 — يعيد الأحدث أولاً فيجب الترتيب تصاعدياً */
function parseBybitKlines(d: unknown): Candle[] {
  const body = d as { retCode?: number; retMsg?: string; result?: { list?: unknown[] } };
  if (typeof body.retCode === 'number' && body.retCode !== 0) {
    throw new Error(`retCode ${body.retCode}: ${body.retMsg ?? ''}`);
  }
  const list = body.result?.list;
  if (!Array.isArray(list) || list.length === 0) throw new Error('رد فارغ');
  const out = list.map((r) => {
    const a = r as [string, string, string, string, string, string, ...unknown[]];
    return {
      t: Number(a[0]),
      o: Number(a[1]),
      h: Number(a[2]),
      l: Number(a[3]),
      c: Number(a[4]),
      v: Number(a[5]),
    };
  });
  out.sort((a, b) => a.t - b.t);
  return out;
}

const BYBIT_INTERVAL: Record<string, string> = { '15m': '15', '1h': '60', '4h': '240' };

const bybit: KlineSource = {
  name: 'bybit',
  async recent(symbol, interval, limit) {
    const iv = BYBIT_INTERVAL[interval];
    if (!iv) throw new Error(`إطار زمني غير مدعوم: ${interval}`);
    return parseBybitKlines(
      await fetchJson(
        `https://api.bybit.com/v5/market/kline?category=spot&symbol=${symbol}&interval=${iv}&limit=${Math.min(limit, 1000)}`
      )
    );
  },
  async history(symbol, interval, startMs) {
    const iv = BYBIT_INTERVAL[interval];
    if (!iv) throw new Error(`إطار زمني غير مدعوم: ${interval}`);
    const bar = BAR_MS[interval] ?? 3_600_000;
    const all: Candle[] = [];
    let t = startMs;
    for (let guard = 0; guard < 10 && t < Date.now(); guard++) {
      const page = parseBybitKlines(
        await fetchJson(
          `https://api.bybit.com/v5/market/kline?category=spot&symbol=${symbol}&interval=${iv}&start=${t}&end=${t + 1000 * bar}&limit=1000`
        )
      );
      if (page.length === 0) break;
      all.push(...page);
      if (page.length < 1000) break;
      t = page[page.length - 1].t + bar;
    }
    return all;
  },
};

const ALL_SOURCES: KlineSource[] = [
  binanceLike('binance', 'https://api.binance.com'),
  binanceLike('binance-vision', 'https://data-api.binance.vision'),
  bybit,
];

/** ترتيب المصادر — قابل للفرض عبر MARKET_SOURCES لأغراض التشخيص */
function orderedSources(): KlineSource[] {
  const forced = (process.env.MARKET_SOURCES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (forced.length === 0) return ALL_SOURCES;
  return forced
    .map((name) => ALL_SOURCES.find((s) => s.name === name))
    .filter((s): s is KlineSource => Boolean(s));
}

export interface RealCandlesResult {
  candles: Candle[];
  /** اسم المصدر الذي نجح فعلاً — يُسجَّل في السجل عند اختلافه عن Binance */
  source: string;
  /** أخطاء المصادر التي فشلت قبل النجاح — للتشخيص الكامل في سجلات التنفيذ */
  errors: string[];
}

/**
 * جلب شموع حقيقية مغلقة من أول مصدر ناجح:
 * - limit محدد  -> آخر limit شمعة متاحة
 * - startMs محدد -> كل الشموع من تلك اللحظة فصاعداً
 * يعيد المصدر المستخدم وأخطاء المحاولات السابقة، أو يرمي BINANCE_UNAVAILABLE
 * صراحة عند فشل جميع المصادر — لا يعيد أبداً بيانات مُصنّعة أو افتراضية.
 */
export async function realCandles(
  symbol: string,
  interval: string,
  opts: { limit?: number; startMs?: number }
): Promise<RealCandlesResult> {
  const errors: string[] = [];
  for (const src of orderedSources()) {
    try {
      const candles =
        opts.startMs !== undefined
          ? await src.history(symbol, interval, opts.startMs)
          : await src.recent(symbol, interval, opts.limit ?? 500);
      if (candles.length === 0) {
        errors.push(`${src.name}: لا شموع في الرد`);
        continue;
      }
      return { candles, source: src.name, errors };
    } catch (e) {
      errors.push(`${src.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error(
    `BINANCE_UNAVAILABLE: تعذر جلب شموع ${symbol} (${interval}) من جميع المصادر — ` +
      `${errors.join(' | ')}. النموذج يقبل القيم الحقيقية فقط ولن تُولَّد شموع بديلة.`
  );
}

/** مدة الشمعة بالميلي ثانية — للطبقات الأعلى التي تحتاجها */
export function candleIntervalMs(interval: string): number {
  return BAR_MS[interval] ?? 0;
}
