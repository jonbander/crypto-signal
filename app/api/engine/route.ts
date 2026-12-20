import { NextResponse } from 'next/server';
import { COINS, coinNameAr } from '@/lib/coins';
import { MemoryStore } from '@/lib/memory';
import { learningProfileFor, MIN_LEARN_SAMPLES, MAX_DRIFT, ADOPT_MARGIN } from '@/lib/learning';

/**
 * لوحة أداء المحرك: مقاييس الربحية + دقة مصنف الهبوط (فرصة أم انهيار)
 * + تشريح الخسائر بعد خروج الوقف + حالة التدريب الذاتي لكل عملة
 */
export async function GET(request: Request) {
  void new URL(request.url).searchParams; // ضمان الديناميكية
  try {
    const g = await MemoryStore.globalStats();

    const perCoin: unknown[] = [];
    const curvePts: Array<{ t: number; pnl: number }> = [];
    let coinsAdopted = 0;
    let coinsConsidered = 0;

    for (const coin of COINS) {
      const signals = await MemoryStore.rawSignals(coin.symbol);
      // حساب جديد إجباري ليعكس أحدث النتائج المحسومة
      const profile = learningProfileFor(coin.symbol, signals, true);
      if (profile.samples >= MIN_LEARN_SAMPLES) coinsConsidered++;
      if (profile.adopted) coinsAdopted++;
      const st = g.perCoin.find((p) => p.symbol === coin.symbol)?.stats;
      for (const s of signals) {
        if (s.status !== 'open' && s.exitTime && s.pnlPct !== undefined) {
          curvePts.push({ t: s.exitTime, pnl: s.pnlPct });
        }
      }
      perCoin.push({
        symbol: coin.symbol,
        nameAr: coinNameAr(coin.symbol),
        total: st?.total ?? 0,
        decided: st?.decided ?? 0,
        wins: st?.wins ?? 0,
        losses: st?.losses ?? 0,
        accuracy:
          st?.accuracy === null || st?.accuracy === undefined
            ? null
            : Number((st.accuracy * 100).toFixed(0)),
        trust: st ? Number(st.trust.toFixed(2)) : 1,
        profitFactor: st?.profitFactor ?? null,
        expectancy: st?.expectancy ?? null,
        profitFactorNet: st?.profitFactorNet ?? null,
        expectancyNet: st?.expectancyNet ?? null,
        drop: st?.drop ?? { oppTotal: 0, oppOk: 0, collTotal: 0, collOk: 0 },
        lossPost: st?.lossPost ?? { recover: 0, plunge: 0, deteriorate: 0, chop: 0, n: 0 },
        learning: {
          samples: profile.samples,
          adopted: profile.adopted,
          accBase: profile.accBase === null ? null : Number((profile.accBase * 100).toFixed(0)),
          accLearned:
            profile.accLearned === null ? null : Number((profile.accLearned * 100).toFixed(0)),
          multipliers: profile.multipliers,
          reliability: profile.reliability,
        },
      });
    }

    // منحنى الأداء التراكمي بترتيب زمني لحظات الخروج
    curvePts.sort((a, b) => a.t - b.t);
    let acc = 0;
    const raw = curvePts.map((p) => {
      acc += p.pnl;
      return Number(acc.toFixed(2));
    });
    // تخفيف النقاط للرسم إذا كثرت
    const curve =
      raw.length > 400
        ? raw.filter((_, idx) => idx % Math.ceil(raw.length / 400) === 0 || idx === raw.length - 1)
        : raw;

    return NextResponse.json({
      global: {
        total: g.total,
        decided: g.decided,
        wins: g.wins,
        losses: g.losses,
        neutral: g.neutral,
        open: g.open,
        accuracy: g.accuracy === null ? null : Number((g.accuracy * 100).toFixed(0)),
        profitFactor: g.profitFactor,
        expectancy: g.expectancy,
        profitFactorNet: g.profitFactorNet,
        expectancyNet: g.expectancyNet,
        drop: g.drop,
        lossPost: g.lossPost,
        gate: g.gate,
        updatedAt: g.updatedAt,
      },
      learning: {
        minSamples: MIN_LEARN_SAMPLES,
        maxDrift: MAX_DRIFT,
        adoptMargin: ADOPT_MARGIN,
        coinsAdopted,
        coinsConsidered,
      },
      curve,
      perCoin,
    });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
