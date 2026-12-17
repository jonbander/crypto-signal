// عدّة قبول التطوير — مقارنة أ/ب على شموع حقيقية مغلقة فقط، بلا أي كتابة على القرص.
//
// السؤال الذي تجيب عنه: هل بوابة الاتجاه الأعلى (نظام 4 ساعات من النموذج المدقق)
// تحسّن جودة إشارات محرك 15 دقيقة فعلاً على التاريخ الحقيقي، أم أنها فلتر إضافي بلا فائدة؟
//
// المنهجية (حرفياً نفس منطق الذاكرة backfillCoin):
// - لكل عملة: 500 شمعة 15 دقيقة حقيقية + نظام 4 ساعات من نقاط تغيّر النموذج المدقق
// - مسح الشموع من رقم 80: تسجيل إشارة عند تغيّر حالة المحرك مع تهدئة 45 دقيقة
// - الوضع الأساسي: القرار بلا حكم نظام (السلوك القديم حرفياً)
// - الوضع المقيّد: القرار مع بوابة نظام 4 ساعات (السلوك الجديد)
// - تقييم كل إشارة بآلية الحواجز الثلاثية نفسها (هدف/وقف ±1.5 ATR خلال 8 شموع)
//   عبر evaluateSignalFromCandles المستخدمة في الذاكرة الحية نفسها
//
// هذا الاختبار إلزامي قبل اعتماد أي تعديل على المحرك: لا نعتمد فكرة لم تُقس على بيانات حقيقية.

import { COINS } from '../lib/coins';
import { getKlines } from '../lib/binance';
import { computeAll } from '../lib/indicators';
import { decideAt, BUY_TH, type Decision } from '../lib/engine';
import { computeValidatedState, get4hHistory } from '../lib/strategy';
import { regimeAt, type Regime4h } from '../lib/regime';
import { evaluateSignalFromCandles, type MemSignal } from '../lib/memory';

const COOLDOWN_MS = 3 * 900_000; // تهدئة 45 دقيقة — مطابقة للذاكرة

interface ModeStats {
  signals: number;
  decided: number;
  open: number;
  wins: number;
  losses: number;
  accuracy: number | null;
  profitFactor: number | null;
  expectancy: number | null;
}

function statsOf(signals: MemSignal[]): ModeStats {
  const decided = signals.filter((s) => s.status === 'win' || s.status === 'loss');
  const wins = decided.filter((s) => s.status === 'win').length;
  let sumWin = 0;
  let sumLoss = 0;
  let pnlSum = 0;
  for (const s of decided) {
    pnlSum += s.pnlPct ?? 0;
    if (s.status === 'win') sumWin += s.pnlPct ?? 0;
    else sumLoss += Math.abs(s.pnlPct ?? 0);
  }
  return {
    signals: signals.length,
    decided: decided.length,
    open: signals.filter((s) => s.status === 'open').length,
    wins,
    losses: decided.length - wins,
    accuracy: decided.length > 0 ? wins / decided.length : null,
    profitFactor: sumLoss > 0 ? Number((sumWin / sumLoss).toFixed(2)) : null,
    expectancy: decided.length > 0 ? Number((pnlSum / decided.length).toFixed(3)) : null,
  };
}

/** إعادة بناء إشارات عملة واحدة في وضع معين (مطابق لمنطق backfillCoin في الذاكرة) */
function replay(
  symbol: string,
  candles: { t: number }[],
  ind: Parameters<typeof decideAt>[0],
  regimeOf: ((t: number) => Regime4h | undefined) | null,
  withRegime: boolean
): MemSignal[] {
  const signals: MemSignal[] = [];
  let lastAction = 'WAIT';
  let lastSigTime = 0;
  for (let i = 80; i < candles.length; i++) {
    const regime4h = withRegime && regimeOf ? (regimeOf(candles[i].t) ?? null) : null;
    const dec: Decision = decideAt(ind, i, BUY_TH, { regime4h });
    if (
      dec.action !== 'WAIT' &&
      dec.action !== lastAction &&
      dec.levels &&
      candles[i].t - lastSigTime >= COOLDOWN_MS
    ) {
      const sig: MemSignal = {
        id: `${symbol}-${candles[i].t}`,
        symbol,
        action: dec.action,
        time: candles[i].t,
        entry: dec.levels.entry,
        target: dec.levels.target,
        stop: dec.levels.stop,
        conf: dec.confidence,
        status: 'open',
        ...(dec.regime ? { regime4h: dec.regime } : {}),
      };
      signals.push(evaluateSignalFromCandles(sig, candles as never));
      lastSigTime = candles[i].t;
    }
    lastAction = dec.action;
  }
  return signals;
}

async function main() {
  console.log('=== عدّة قبول التطوير: المحرك الأساسي مقابل المحرك ببوابة نظام 4 ساعات ===');
  const t0 = Date.now();

  // شموع بيتكوين كمرجع عدوى السوق (نفس شرط الدورة الحية)
  const btcCandles = await getKlines('BTCUSDT', '15m', 500);
  const btcN = btcCandles.length;
  const btcDropPct =
    btcN > 6 && btcCandles[btcN - 7].c > 0
      ? ((btcCandles[btcN - 1].c - btcCandles[btcN - 7].c) / btcCandles[btcN - 7].c) * 100
      : undefined;

  const base: MemSignal[] = [];
  const gated: MemSignal[] = [];
  const skipped: string[] = [];
  const perCoinRows: Array<Record<string, unknown>> = [];

  for (const coin of COINS) {
    try {
      const candles = coin.symbol === 'BTCUSDT' ? btcCandles : await getKlines(coin.symbol, '15m', 500);
      if (candles.length < 80) throw new Error(`شموع غير كافية (${candles.length})`);
      const ind = computeAll(candles);

      // نظام 4 ساعات — أفضل جهد: فشله يعطل البوابة لهذه العملة في هذا الاختبار
      let regimeOf: ((t: number) => Regime4h | undefined) | null = null;
      try {
        const { candles: c4h, source } = await get4hHistory(coin);
        if (source !== 'none' && c4h.length > 0) {
          const st = computeValidatedState(coin, c4h);
          if (st.ready) {
            const flips = st.flips;
            regimeOf = (t) => regimeAt(flips, t);
          }
        }
      } catch {
        regimeOf = null;
      }

      const sBase = replay(coin.symbol, candles, ind, regimeOf, false);
      const sGated = replay(coin.symbol, candles, ind, regimeOf, true);
      base.push(...sBase);
      gated.push(...sGated);
      const stB = statsOf(sBase);
      const stG = statsOf(sGated);
      perCoinRows.push({
        coin: coin.symbol.replace('USDT', ''),
        regimeAvailable: regimeOf !== null,
        base: { sig: stB.signals, acc: stB.accuracy, pf: stB.profitFactor, exp: stB.expectancy },
        gated: { sig: stG.signals, acc: stG.accuracy, pf: stG.profitFactor, exp: stG.expectancy },
      });
      console.log(
        `[${coin.symbol}] أساسي: ${stB.signals} إشارة (دقة ${stB.accuracy === null ? '—' : (stB.accuracy * 100).toFixed(0) + '%'}) ` +
          `| ببوابة: ${stG.signals} إشارة (دقة ${stG.accuracy === null ? '—' : (stG.accuracy * 100).toFixed(0) + '%'})`
      );
    } catch (e) {
      skipped.push(coin.symbol);
      console.warn(`[${coin.symbol}] تخطي: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const b = statsOf(base);
  const g = statsOf(gated);
  const result = {
    ok: skipped.length < COINS.length,
    durationMs: Date.now() - t0,
    skipped,
    perCoin: perCoinRows,
    totals: {
      baseline: b,
      regimeGated: g,
      accuracyDeltaPct: b.accuracy !== null && g.accuracy !== null ? (g.accuracy - b.accuracy) * 100 : null,
      note:
        'الوضع الأساسي = السلوك القديم حرفياً (بلا حكم نظام). الوضع المقيّد = بوابة نظام 4 ساعات. ' +
        'التقييم بآلية الحواجز الثلاثية نفسها على نفس الشموع الحقيقية المغلقة.',
    },
  };
  console.log('=== النتيجة النهائية (JSON) ===');
  console.log(JSON.stringify(result, null, 2));
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack ?? e.message : e);
  process.exitCode = 1;
});
