// قياس الاختلاف الفعلي بين Binance وBybit على نفس الشموع المغلقة — بلا أي وسيط
//
// الخلفية: النموذج تدرب تاريخياً على بيانات Binance، بينما التشغيل الحي على خوادم
// التنفيذ قد يمر عبر مرآة Binance أو Bybit. هذا السكربت يجيب كمّياً: كم يختلف
// سعر الإغلاق بين المصدرين على نفس الشمعة المغلقة؟ — النتيجة تحدد ما إذا كانت
// الإحصاءات القادمة من المصدرين قابلة للدمج أم يجب فصلها.
//
// الاستخدام: npx tsx scripts/compare-sources.ts [--bars=100] [--interval=15m]
// يعيد جدولاً لكل عملة + ملخصاً إجمالياً. لا يكتب على القرص ولا يلمس الذاكرة.

import { COINS } from '../lib/coins';

const BAR_MS: Record<string, number> = { '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000 };
const BYBIT_INTERVAL: Record<string, string> = { '15m': '15', '1h': '60', '4h': '240' };

async function fetchJson(url: string, timeoutMs = 10_000): Promise<unknown> {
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

interface RawKline {
  t: number;
  c: number;
}

async function binanceCloses(symbol: string, interval: string, bars: number): Promise<RawKline[]> {
  const raw = (await fetchJson(
    `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${bars + 1}`
  )) as unknown[];
  return (raw as [number, string, string, string, string, string, ...unknown[]][]).map((a) => ({
    t: Number(a[0]),
    c: Number(a[4]),
  }));
}

async function bybitCloses(symbol: string, interval: string, bars: number): Promise<RawKline[]> {
  const iv = BYBIT_INTERVAL[interval];
  const body = (await fetchJson(
    `https://api.bybit.com/v5/market/kline?category=spot&symbol=${symbol}&interval=${iv}&limit=${Math.min(bars + 1, 1000)}`
  )) as { retCode?: number; retMsg?: string; result?: { list?: unknown[] } };
  if (typeof body.retCode === 'number' && body.retCode !== 0) {
    throw new Error(`retCode ${body.retCode}: ${body.retMsg ?? ''}`);
  }
  const list = body.result?.list ?? [];
  const out = (list as [string, string, string, string, string, string, ...unknown[]][]).map((a) => ({
    t: Number(a[0]),
    c: Number(a[4]),
  }));
  return out.sort((a, b) => a.t - b.t);
}

/** إسقاط الشمعة غير المغلقة إن وُجدت — المقارنة على المغلقة فقط */
function closedOnly(rows: RawKline[], interval: string): RawKline[] {
  const bar = BAR_MS[interval] ?? 0;
  const now = Date.now();
  return rows.filter((r) => r.t + bar <= now);
}

async function main() {
  const args = process.argv.slice(2);
  const bars = Math.max(10, Math.min(1000, Number(args.find((a) => a.startsWith('--bars='))?.split('=')[1] ?? 100)));
  const interval = (args.find((a) => a.startsWith('--interval='))?.split('=')[1] ?? '15m');
  console.log(
    `=== مقارنة المصادر: Binance مقابل Bybit — ${interval} — آخر ${bars} شمعة مغلقة لكل عملة ===`
  );

  const rows: Array<Record<string, unknown>> = [];
  const perSource: Record<string, { ok: number; fail: number }> = {
    binance: { ok: 0, fail: 0 },
    bybit: { ok: 0, fail: 0 },
  };

  for (const coin of COINS) {
    let bin: RawKline[] = [];
    let byb: RawKline[] = [];
    const errors: string[] = [];
    try {
      bin = closedOnly(await binanceCloses(coin.symbol, interval, bars), interval);
      perSource.binance.ok++;
    } catch (e) {
      perSource.binance.fail++;
      errors.push(`binance: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      byb = closedOnly(await bybitCloses(coin.symbol, interval, bars), interval);
      perSource.bybit.ok++;
    } catch (e) {
      perSource.bybit.fail++;
      errors.push(`bybit: ${e instanceof Error ? e.message : String(e)}`);
    }

    if (bin.length === 0 || byb.length === 0) {
      rows.push({ coin: coin.symbol.replace('USDT', ''), aligned: 0, error: errors.join(' | ') || 'بلا شموع' });
      console.warn(`[${coin.symbol}] تخطي — ${errors.join(' | ') || 'بلا شموع'}`);
      continue;
    }

    const bybMap = new Map(byb.map((r) => [r.t, r.c]));
    const diffs: number[] = [];
    let latestSharedT = 0;
    for (const r of bin) {
      const other = bybMap.get(r.t);
      if (other === undefined || other <= 0) continue;
      diffs.push((Math.abs(r.c - other) / other) * 100);
      if (r.t > latestSharedT) latestSharedT = r.t;
    }
    const maxDiff = diffs.length > 0 ? Math.max(...diffs) : NaN;
    const meanDiff = diffs.length > 0 ? diffs.reduce((a, b) => a + b, 0) / diffs.length : NaN;
    const over01 = diffs.filter((d) => d > 0.1).length;
    rows.push({
      coin: coin.symbol.replace('USDT', ''),
      alignedBars: diffs.length,
      meanDiffPct: Number(meanDiff.toFixed(4)),
      maxDiffPct: Number(maxDiff.toFixed(4)),
      barsOver0_1Pct: over01,
      latestSharedBar: new Date(latestSharedT).toISOString(),
    });
    console.log(
      `[${coin.symbol}] شموع مشتركة ${diffs.length} · متوسط الفرق ${meanDiff.toFixed(4)}% · ` +
        `أقصى فرق ${maxDiff.toFixed(4)}% · شموع فوق 0.1%: ${over01}`
    );
  }

  console.log('=== الملخص ===');
  console.log(
    JSON.stringify(
      {
        ok: rows.filter((r) => r.alignedBars !== 0).length > 0,
        interval,
        bars,
        sources: perSource,
        rows,
        note:
          'الفرق المتوسط ~0% متوقع (نفس الأصل التداولي) — ما يهم هو أقصى فرق وشجرة الشموع فوق 0.1%: ' +
          'إذا بقيت شبه معدومة فدمج نتائج المصدرين مقبول؛ وإلا فافصل الإحصاءات لكل مصدر.',
      },
      null,
      2
    )
  );
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack ?? e.message : e);
  process.exitCode = 1;
});
