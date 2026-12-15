import { NextResponse } from 'next/server';
import { COINS, coinNameAr, coinDecimals } from '@/lib/coins';
import {
  get4hHistory,
  computeValidatedState,
  STRATEGY_VALIDATION,
  type StrategySource,
} from '@/lib/strategy';

/** حالة النموذج المدقق (بوابة الزخم · 4 ساعات) لكل العملات */
export async function GET() {
  try {
    const results = await Promise.all(
      COINS.map(async (coin) => {
        try {
          const { candles, source } = await get4hHistory(coin);
          if (source === 'none' || candles.length === 0) {
            return {
              symbol: coin.symbol,
              nameAr: coinNameAr(coin.symbol),
              decimals: coinDecimals(coin.symbol),
              price: 0,
              entryRef: 0,
              flips: [],
              side: 'FLAT' as const,
              sinceT: null,
              barsHeld: 0,
              newSignal: false,
              emaFast: 0,
              emaSlow: 0,
              gapPct: 0,
              atrPct: 0,
              atrMedianPct: 0,
              volActive: false,
              lastBarT: 0,
              note: 'تعذر جلب تاريخ شموع 4 ساعات',
              ready: false,
              error: 'fetch-failed',
            };
          }
          const st = computeValidatedState(coin, candles);
          return {
            ...st,
            nameAr: coinNameAr(coin.symbol),
            decimals: coinDecimals(coin.symbol),
            error: null,
          };
        } catch (e) {
          return {
            symbol: coin.symbol,
            nameAr: coinNameAr(coin.symbol),
            decimals: coinDecimals(coin.symbol),
            price: 0,
            entryRef: 0,
            flips: [],
            side: 'FLAT' as const,
            sinceT: null,
            barsHeld: 0,
            newSignal: false,
            emaFast: 0,
            emaSlow: 0,
            gapPct: 0,
            atrPct: 0,
            atrMedianPct: 0,
            volActive: false,
            lastBarT: 0,
            note: 'خطأ في الحساب',
            ready: false,
            error: String(e),
          };
        }
      })
    );

    const anyLive = results.some((r) => r.error === null);
    const source: StrategySource = anyLive ? 'live' : 'none';

    return NextResponse.json({
      updatedAt: Date.now(),
      source,
      validation: STRATEGY_VALIDATION,
      coins: results,
    });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
