import { NextResponse } from 'next/server';
import { COIN_MAP, COINS } from '@/lib/coins';
import { getKlines, marketSummary } from '@/lib/binance';
import { computeAll } from '@/lib/indicators';
import { decideAt } from '@/lib/engine';
import { MemoryStore } from '@/lib/memory';

const TIMEFRAMES = ['15m', '1h', '4h', '1d'] as const;
const TF_AR: Record<string, string> = {
  '15m': '15 دقيقة',
  '1h': 'ساعة',
  '4h': '4 ساعات',
  '1d': 'يوم',
};

/** شاشة العملة: شموع + مؤشرات + توصية + ذاكرة العملة */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const symbol = url.searchParams.get('symbol') ?? 'BTCUSDT';
    const tf = url.searchParams.get('tf') ?? '15m';
    const coin = COIN_MAP.get(symbol);
    if (!coin) {
      return NextResponse.json({ error: 'رمز غير معروف' }, { status: 400 });
    }
    const tfSafe = (TIMEFRAMES as readonly string[]).includes(tf) ? tf : '15m';

    // 1) بيانات مراقبة النموذج (15 دقيقة دائماً)
    const { candles, source } = await getKlines(symbol, '15m', 500);
    const ind = computeAll(candles);
    const i = Math.max(80, candles.length - 2);
    const dec = decideAt(ind, i);
    const sum = marketSummary(candles);

    // 2) تحديث الذاكرة وتطبيق درجة الثقة المتراكمة
    const mem = await MemoryStore.updateCoin(symbol, candles, ind, dec, source);
    const trust = mem.stats.trust;
    const confidence = mem.learning.blocked ? 5 : Math.max(5, Math.min(98, Math.round(dec.confidence * trust)));

    // 3) شموع الرسم البياني حسب الإطار المختار
    const chart = await getKlines(symbol, tfSafe, 120);
    const recent = await MemoryStore.recentSignals(symbol, 12);

    return NextResponse.json({
      coin: {
        symbol: coin.symbol,
        name: coin.name,
        nameAr: coin.nameAr,
        decimals: coin.decimals,
      },
      price: sum.price,
      change24h: sum.change24h,
      vol24h: sum.vol24h,
      source,
      updatedAt: Date.now(),
      monitor: {
        interval: '15m',
        intervalAr: TF_AR['15m'],
        candlesSeen: candles.length,
        lastCandleTime: candles[i].t,
      },
      chart: {
        tf: tfSafe,
        tfAr: TF_AR[tfSafe],
        candles: chart.candles.slice(-90),
      },
      decision: {
        action: mem.learning.action,
        learning: { blocked: mem.learning.blocked, evidenceCount: mem.learning.evidenceCount, similarLosses: mem.learning.similarLosses, adverseRate: mem.learning.adverseRate, reason: mem.learning.reason },
        score: Number(dec.score.toFixed(3)), 
        confidence,
        rawConfidence: dec.confidence,
        agreement: Number((dec.agreement * 100).toFixed(0)),
        factors: dec.factors.map((f) => ({
          key: f.key,
          label: f.label,
          display: f.display,
          verdict: f.verdict,
          score: Number(f.score.toFixed(2)),
          weight: f.weight,
          note: f.note,
        })),
        reasons: mem.learning.reason ? [...dec.reasons, mem.learning.reason] : dec.reasons,
        guard: dec.guard ?? mem.learning.reason,
        levels: dec.levels && !mem.learning.blocked
          ? {
              entry: dec.levels.entry,
              target: dec.levels.target,
              stop: dec.levels.stop,
              riskReward: Number(
                (
                  Math.abs(dec.levels.target - dec.levels.entry) /
                  Math.max(0.0000001, Math.abs(dec.levels.entry - dec.levels.stop))
                ).toFixed(2)
              ),
            }
          : null,
      },
      memory: {
        stats: {
          total: mem.stats.total,
          open: mem.stats.open,
          wins: mem.stats.wins,
          losses: mem.stats.losses,
          neutral: mem.stats.neutral,
          accuracy:
            mem.stats.accuracy === null ? null : Number((mem.stats.accuracy * 100).toFixed(0)),
          trust: Number(trust.toFixed(2)),
        },
        recentSignals: recent,
      },
    });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  // تصفير الذاكرة وإعادة بنائها من التاريخ
  try {
    const url = new URL(request.url);
    const symbol = url.searchParams.get('symbol');
    if (symbol && !COIN_MAP.get(symbol)) {
      return NextResponse.json({ error: 'رمز غير معروف' }, { status: 400 });
    }
    void COINS;
    await MemoryStore.reset(symbol ?? undefined);
    return NextResponse.json({ ok: true, reset: true });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
