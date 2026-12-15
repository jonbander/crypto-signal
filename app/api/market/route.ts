import { NextResponse } from 'next/server';
import { COINS } from '@/lib/coins';
import { getKlines, marketSummary } from '@/lib/binance';
import { computeAll } from '@/lib/indicators';
import { decideAt, BUY_TH } from '@/lib/engine';
import { learningProfileFor } from '@/lib/learning';
import { MemoryStore } from '@/lib/memory';

/** شاشة السوق: كل عملة + توصية النموذج الحالية + سياق الهبوط */
export async function GET(request: Request) {
  void new URL(request.url).searchParams; // ضمان الديناميكية
  try {
    // شموع بيتكوين كمرجع لعدوى السوق — قيم حقيقية فقط، والانقطاع يرمي خطأ صريحاً
    const btcCandles = await getKlines('BTCUSDT', '15m', 500);
    const n = btcCandles.length;
    const btcDropNow =
      n > 6 && btcCandles[n - 7].c > 0
        ? ((btcCandles[n - 1].c - btcCandles[n - 7].c) / btcCandles[n - 7].c) * 100
        : undefined;

    const out = [] as unknown[];
    for (const coin of COINS) {
      const candles = await getKlines(coin.symbol, '15m', 500);
      const ind = computeAll(candles);
      const i = candles.length - 1;
      // الأوزان المتعلمة لهذه العملة (إن اعتمدتها حلقة التدريب الذاتي)
      const signals = await MemoryStore.rawSignals(coin.symbol);
      const profile = learningProfileFor(coin.symbol, signals);
      const btcDropPct = coin.symbol === 'BTCUSDT' ? undefined : btcDropNow;
      const dec = decideAt(ind, i, BUY_TH, {
        mult: profile.adopted ? profile.multipliers : null,
        btcDropPct,
      });
      const sum = marketSummary(candles);
      const mem = await MemoryStore.updateCoin(coin.symbol, candles, ind, dec);
      const conf = Math.max(5, Math.min(98, Math.round(dec.confidence * mem.stats.trust)));
      out.push({
        symbol: coin.symbol,
        name: coin.name,
        nameAr: coin.nameAr,
        decimals: coin.decimals,
        price: sum.price,
        change24h: sum.change24h,
        spark: candles.slice(-60).map((c) => c.c),
        action: dec.action,
        score: Number(dec.score.toFixed(3)),
        confidence: conf,
        trust: Number(mem.stats.trust.toFixed(2)),
        accuracy: mem.stats.accuracy === null ? null : Number((mem.stats.accuracy * 100).toFixed(0)),
        signals: mem.stats.total,
        weightsUsed: dec.weightsUsed,
        drop:
          dec.ctx && dec.ctx.verdict !== 'none'
            ? { verdict: dec.ctx.verdict, label: dec.ctx.label }
            : null,
      });
    }
    return NextResponse.json({ coins: out, updatedAt: Date.now() });
  } catch {
    // لا بيانات افتراضية: عند انقطاع Binance يُعاد خطأ صريح وتعرض الواجهة حالة الانقطاع
    return NextResponse.json(
      {
        error: 'تعذر الاتصال ببيانات Binance الحقيقية — النموذج لا يقبل قيماً افتراضية، وستعاد المحاولة تلقائياً',
        offline: true,
      },
      { status: 503 }
    );
  }
}
