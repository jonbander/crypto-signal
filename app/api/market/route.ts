import { NextResponse } from 'next/server';
import { COINS } from '@/lib/coins';
import { getKlines, marketSummary } from '@/lib/binance';
import { computeAll } from '@/lib/indicators';
import { decideAt } from '@/lib/engine';
import { MemoryStore } from '@/lib/memory';

/** شاشة السوق: كل عملة + توصية النموذج الحالية */
export async function GET(request: Request) {
  void new URL(request.url).searchParams; // ضمان الديناميكية
  try {
    const out = [] as unknown[];
    let source: 'live' | 'sim' = 'live';
    for (const coin of COINS) {
      const { candles, source: src } = await getKlines(coin.symbol, '15m', 500);
      if (src === 'sim') source = 'sim';
      const ind = computeAll(candles);
      const i = Math.max(80, candles.length - 2);
      const dec = decideAt(ind, i);
      const sum = marketSummary(candles);
      const mem = await MemoryStore.updateCoin(coin.symbol, candles, ind, dec, src);
      const conf = mem.learning.blocked ? 5 : Math.max(5, Math.min(98, Math.round(dec.confidence * mem.stats.trust)));
      out.push({
        symbol: coin.symbol,
        name: coin.name,
        nameAr: coin.nameAr,
        decimals: coin.decimals,
        price: sum.price,
        change24h: sum.change24h,
        spark: candles.slice(-60).map((c) => c.c),
        action: mem.learning.action,
        learning: { blocked: mem.learning.blocked, evidenceCount: mem.learning.evidenceCount, similarLosses: mem.learning.similarLosses, adverseRate: mem.learning.adverseRate, reason: mem.learning.reason },
        score: Number(dec.score.toFixed(3)),
        confidence: conf,
        trust: Number(mem.stats.trust.toFixed(2)),
        accuracy: mem.stats.accuracy === null ? null : Number((mem.stats.accuracy * 100).toFixed(0)),
        signals: mem.stats.total,
      });
    }
    return NextResponse.json({ coins: out, source, updatedAt: Date.now() });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
