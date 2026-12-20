import { NextResponse } from 'next/server';
import { MemoryStore } from '@/lib/memory';
import { coinNameAr, coinDecimals } from '@/lib/coins';

/** شاشة الذاكرة المتراكمة: إحصاءات النموذج وسجل إشاراته + بطاقة ارتباط الذاكرة بالنموذج */
export async function GET(request: Request) {
  void new URL(request.url).searchParams; // ضمان الديناميكية
  try {
    const global = await MemoryStore.globalStats();
    const recent = await MemoryStore.allRecentSignals(20);
    return NextResponse.json({
      model: MemoryStore.modelMeta(),
      global: {
        wins: global.wins,
        losses: global.losses,
        neutral: global.neutral,
        open: global.open,
        total: global.total,
        accuracy: global.accuracy === null ? null : Number((global.accuracy * 100).toFixed(0)),
        updatedAt: global.updatedAt,
      },
      perCoin: global.perCoin.map((c) => ({
        symbol: c.symbol,
        nameAr: coinNameAr(c.symbol),
        decimals: coinDecimals(c.symbol),
        total: c.stats.total,
        open: c.stats.open,
        wins: c.stats.wins,
        losses: c.stats.losses,
        neutral: c.stats.neutral,
        accuracy:
          c.stats.accuracy === null ? null : Number((c.stats.accuracy * 100).toFixed(0)),
        trust: Number(c.stats.trust.toFixed(2)),
      })),
      recent: recent.map((s) => ({ ...s })),
      // طبقة الفهم: آخر استنتاجات النموذج من ذاكرته (مخزنة في memory.json منذ آخر دورة جمع)
      insights: MemoryStore.currentInsights(),
    });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
