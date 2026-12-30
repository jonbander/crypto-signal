// مجمع الذاكرة التلقائي — يعمل على GitHub Actions كل 15 دقيقة بلا تدخل بشري
// ولا يحتاج فتح التطبيق إطلاقاً.
//
// سياسة البيانات الصارمة: قيم حقيقية مغلقة فقط — Binance أولاً ثم مرآته الرسمية
// (binance.vision) ثم Bybit. getKlines ترمي خطأ (BINANCE_UNAVAILABLE) عند فشل جميع
// المصادر ولا تولّد شموع افتراضية أبداً — فتفشل الدورة صراحة ولا تُحدّث الذاكرة
// إلا من قيم حقيقية، ويُختم مصدر كل عملة داخل memory.json (sync.provider).
//
// كل دورة:
// 1) جلب شموع بيتكوين (مرجع عدوى السوق لمصنف الهبوط) — فشلها يوقف الدورة كاملة
// 1ب) نظام 4 ساعات من النموذج المدقق — مزود بوابة الاتجاه الأعلى (قياس دائم، حجب اختياري REGIME_GATE=on)
// 2) تحميل الذاكرة من data/memory.json في المستودع
//    — وإن كانت فارغة (بعد تصفير) تُبنى من الصفر من تاريخ شموع حقيقية فقط
// 3) لكل عملة: جلب شموع حقيقية + قرار النموذج + تقييم المفتوح وتسجيل الجديد
//    (فشل عملة يُتجاوز دون أي بديل افتراضي)
// 4) كتابة data/memory.json (الذاكرة الخام مع بطاقة ارتباط النموذج)
//    + data/MEMORY.md (السجل المقروء المرتبط بالنموذج مع جدولي المعايرة)
// 5) يثبّت سير العمل الملفين — فيصبح سجل التثبيتات هو التاريخ الكامل للذاكرة

import { writeFileSync } from 'node:fs';
import { COINS } from '../lib/coins';
import { getKlines, lastSourceOf } from '../lib/binance';
import { computeAll } from '../lib/indicators';
import { decideAt, BUY_TH } from '../lib/engine';
import { learningProfileFor } from '../lib/learning';
import { computeValidatedState, get4hHistory } from '../lib/strategy';
import { regimeAt, type Regime4h } from '../lib/regime';
import { MemoryStore, REGIME_GATE_ENABLED } from '../lib/memory';

async function main() {
  const started = Date.now();

  // 1) مرجع بيتكوين أولاً — بلا قيم حقيقية للسوق المرجعي لا تحدث أي دورة
  const btcCandles = await getKlines('BTCUSDT', '15m', 500);
  const btcN = btcCandles.length;
  const btcDropPct =
    btcN > 6 && btcCandles[btcN - 7].c > 0
      ? ((btcCandles[btcN - 1].c - btcCandles[btcN - 7].c) / btcCandles[btcN - 7].c) * 100
      : undefined;

  // 1ب) نظام 4 ساعات من النموذج المدقق — بوابة الاتجاه الأعلى لمحرك 15 دقيقة.
  //     أفضل جهد: فشل حساب نظام عملة ما يعطّل البوابة لها فقط (قرار المحرك دون حكم
  //     نظام يطابق السلوك القديم حرفياً) — لا تتوقف الدورة بسبب هذه البوابة أبداً.
  const regimes = new Map<string, (t: number) => Regime4h | undefined>();
  await Promise.all(
    COINS.map(async (coin) => {
      try {
        const { candles, source } = await get4hHistory(coin);
        if (source === 'none' || candles.length === 0) return;
        if (source === 'stale') {
          // نظام خارج التزامن لا يصلح حكماً: لا حجب ولا لقطة من نقاط تغيّر قديمة
          console.warn(`[نظام4س] ${coin.symbol}: بيانات قديمة (stale) — تعطيل حكم النظام لهذه الدورة`);
          return;
        }
        const st = computeValidatedState(coin, candles);
        if (!st.ready) return;
        const flips = st.flips;
        regimes.set(coin.symbol, (t) => regimeAt(flips, t));
        console.log(`[نظام4س] ${coin.symbol}: ${st.side} — ${flips.length} نقطة تغيّر في النافذة`);
      } catch (e) {
        console.warn(`[نظام4س] ${coin.symbol}: تعطيل البوابة لهذه الدورة (${e instanceof Error ? e.message : String(e)})`);
      }
    })
  );
  MemoryStore.setRegimeProvider((symbol, t) => regimes.get(symbol)?.(t));

  // 2) الذاكرة المرجعية من المستودع — وإن كانت فارغة (بعد تصفير) تُبنى من الصفر
  //    من تاريخ شموع حقيقية فقط (500 شمعة لكل عملة) قبل التحديث اللحظي
  await MemoryStore.ready();
  const pre = await MemoryStore.globalStats();
  if (pre.total === 0) {
    console.log('الذاكرة فارغة — بناء أولي كامل من تاريخ شموع حقيقية (500 شمعة لكل عملة)');
    await MemoryStore.backfillAll();
  }

  // 3) تحديث الذاكرة من شموع حقيقية فقط
  const actions: Record<string, number> = {};
  const skipped: string[] = [];
  let collected = 0;
  let regimeBlocked = 0;
  for (const coin of COINS) {
    try {
      const candles =
        coin.symbol === 'BTCUSDT' ? btcCandles : await getKlines(coin.symbol, '15m', 500);
      if (candles.length < 80) throw new Error(`شموع غير كافية (${candles.length})`);
      const indicators = computeAll(candles);
      const signals = await MemoryStore.rawSignals(coin.symbol);
      const profile = learningProfileFor(coin.symbol, signals, true);
      const regimeOf = regimes.get(coin.symbol) ?? null;
      const regime4h = regimeOf ? (regimeOf(candles[candles.length - 1].t) ?? null) : null;
      const decision = decideAt(indicators, candles.length - 1, BUY_TH, {
        mult: profile.adopted ? profile.multipliers : null,
        btcDropPct: coin.symbol === 'BTCUSDT' ? undefined : btcDropPct,
        // الحجب الفعلي فقط عند تفعيل البوابة صراحة — القياس يجري دائماً
        regime4h: REGIME_GATE_ENABLED ? regime4h : null,
      });
      if (decision.regimeGuard) regimeBlocked++;
      await MemoryStore.updateCoin(
        coin.symbol,
        candles,
        indicators,
        decision,
        regime4h,
        lastSourceOf(coin.symbol, '15m')
      );
      actions[decision.action] = (actions[decision.action] ?? 0) + 1;
      collected++;
    } catch (e) {
      // عملة بلا اتصال تُتجاوز هذه الدورة — لا بديل افتراضي ولا تخمين
      skipped.push(coin.symbol);
      console.warn(`[${coin.symbol}] تخطي الدورة: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (collected === 0) {
    throw new Error('فشل جلب بيانات حقيقية لكل العملات — لن تُحدّث الذاكرة في هذه الدورة');
  }
  // تزامن الذاكرة الزمني: الدورة تُحفظ كاملة أو لا تُحفظ (سماح لعاملة واحدة معطوبة فقط) —
  // خلط تحديثات طازجة وقدماء يفسد المقارنات بين العملات ومعايرة الثقة
  if (skipped.length > 1) {
    throw new Error(
      `فشلت ${skipped.length} عملات (${skipped.join(', ')}) — إلغاء حفظ الدورة للحفاظ على تزامن الذاكرة الزمني`
    );
  }

  // 4+5) الحفظ الفوري ثم طبقة الفهم ثم توليد السجل المقروء المرتبط بالنموذج
  await MemoryStore.flush();
  // طبقة الفهم: استنتاج ما فهمه النموذج من ذاكرته المحدثة — يُخزن في memory.json
  // ويظهر في MEMORY.md وAPI الذاكرة. فشل الاستنتاج يفشل الدورة صراحة (لا صمت).
  const insights = await MemoryStore.deriveInsightsNow();
  writeFileSync('data/MEMORY.md', await MemoryStore.memoryMarkdown(), 'utf8');

  const stats = await MemoryStore.globalStats();
  console.log(
    JSON.stringify({
      ok: true,
      at: new Date().toISOString(),
      durationMs: Date.now() - started,
      collected,
      skipped,
      actions,
      regimeGateBlocked: regimeBlocked,
      regimesActive: regimes.size,
      regimeGate: REGIME_GATE_ENABLED ? 'on' : 'off',
      total: stats.total,
      wins: stats.wins,
      losses: stats.losses,
      neutral: stats.neutral,
      open: stats.open,
      gatePassed: stats.gate.passed.n,
      gateBlocked: stats.gate.blocked.n,
      insights: insights.insights.length,
      insightsCritical: insights.insights.filter((i) => i.severity === 'critical').length,
      insightsWarn: insights.insights.filter((i) => i.severity === 'warn').length,
      stopExpS0: stats.stopExp.S0?.recorded ?? 0,
      stopExpS1: stats.stopExp.S1?.recorded ?? 0,
    })
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
