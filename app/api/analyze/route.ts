import { NextResponse } from 'next/server';
import { COIN_MAP, COINS } from '@/lib/coins';
import { getKlines, marketSummary } from '@/lib/binance';
import { computeAll } from '@/lib/indicators';
import { decideAt, BUY_TH } from '@/lib/engine';
import { learningProfileFor } from '@/lib/learning';
import { MemoryStore } from '@/lib/memory';

const TIMEFRAMES = ['15m', '1h', '4h', '1d'] as const;
const TF_AR: Record<string, string> = {
  '15m': '15 دقيقة',
  '1h': 'ساعة',
  '4h': '4 ساعات',
  '1d': 'يوم',
};

/** شاشة العملة: شموع + مؤشرات + توصية + سياق الهبوط + ذاكرة العملة */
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

    // 1) بيانات مراقبة النموذج (15 دقيقة دائماً) — قيم حقيقية فقط
    const candles = await getKlines(symbol, '15m', 500);
    const ind = computeAll(candles);
    const i = candles.length - 1;

    // عدوى بيتكوين لمصنف الهبوط + الأوزان المتعلمة لهذه العملة
    let btcDropPct: number | undefined;
    if (symbol !== 'BTCUSDT') {
      const btcCandles = await getKlines('BTCUSDT', '15m', 500);
      const n = btcCandles.length;
      if (n > 6 && btcCandles[n - 7].c > 0) {
        btcDropPct = ((btcCandles[n - 1].c - btcCandles[n - 7].c) / btcCandles[n - 7].c) * 100;
      }
    }
    const signals = await MemoryStore.rawSignals(symbol);
    const profile = learningProfileFor(symbol, signals);
    const dec = decideAt(ind, i, BUY_TH, {
      mult: profile.adopted ? profile.multipliers : null,
      btcDropPct,
    });
    const sum = marketSummary(candles);

    // 2) تحديث الذاكرة وتطبيق درجة الثقة المتراكمة
    const mem = await MemoryStore.updateCoin(symbol, candles, ind, dec);
    const trust = mem.stats.trust;
    const confidence = Math.max(5, Math.min(98, Math.round(dec.confidence * trust)));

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
        candles: chart.slice(-90),
      },
      decision: {
        action: dec.action,
        score: Number(dec.score.toFixed(3)),
        confidence,
        rawConfidence: dec.confidence,
        agreement: Number((dec.agreement * 100).toFixed(0)),
        weightsUsed: dec.weightsUsed,
        factors: dec.factors.map((f) => ({
          key: f.key,
          label: f.label,
          display: f.display,
          verdict: f.verdict,
          score: Number(f.score.toFixed(2)),
          weight: Number(f.weight.toFixed(2)),
          note: f.note,
        })),
        reasons: dec.reasons,
        guard: dec.guard,
        levels: dec.levels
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
      context: dec.ctx
        ? {
            verdict: dec.ctx.verdict,
            label: dec.ctx.label,
            score: Number(dec.ctx.score.toFixed(2)),
            reasons: dec.ctx.reasons,
            features: {
              dropAtr: Number(dec.ctx.features.dropAtr.toFixed(2)),
              dropPct: Number(dec.ctx.features.dropPct.toFixed(2)),
              volumeRatio: Number(dec.ctx.features.volumeRatio.toFixed(2)),
              btcDropPct: dec.ctx.features.btcDropPct,
            },
          }
        : null,
      learning: {
        adopted: profile.adopted,
        samples: profile.samples,
        accBase: profile.accBase === null ? null : Number((profile.accBase * 100).toFixed(0)),
        accLearned:
          profile.accLearned === null ? null : Number((profile.accLearned * 100).toFixed(0)),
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
        drop: mem.stats.drop,
        recentSignals: recent,
      },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // انقطاع Binance: خطأ صريح بلا أي بيانات افتراضية بديلة
    if (msg.startsWith('BINANCE_UNAVAILABLE')) {
      return NextResponse.json(
        {
          error:
            'تعذر الاتصال ببيانات Binance الحقيقية — النموذج لا يقبل قيماً افتراضية، وستعاد المحاولة تلقائياً',
          offline: true,
        },
        { status: 503 }
      );
    }
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function POST(request: Request) {
  // تصفير الذاكرة وإعادة بنائها من التاريخ (بصيغة التدريب الذاتي الجديدة)
  try {
    const url = new URL(request.url);
    const symbol = url.searchParams.get('symbol');
    if (symbol && COIN_MAP.get(symbol)) {
      return NextResponse.json({ error: 'رمز غير مدعوم' }, { status: 400 });
    }
    void COINS;
    await MemoryStore.reset();
    return NextResponse.json({ ok: true, reset: true });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
