// مجمع الذاكرة التلقائي — يعمل على GitHub Actions كل 15 دقيقة بلا تدخل بشري
// ولا يحتاج فتح التطبيق إطلاقاً.
//
// سياسة البيانات الصارمة: قيم حقيقية مغلقة من Binance فقط. getKlines ترمي خطأ
// (BINANCE_UNAVAILABLE) عند تعذر الاتصال ولا تولَّد شموع افتراضية أبداً — فتفشل
// الدورة صراحة ولا تُحدَّث الذاكرة إلا من قيم حقيقية.
//
// كل دورة:
// 1) جلب شموع بيتكوين (مرجع عدوى السوق لمصنف الهبوط) — فشلها يوقف الدورة كاملة
// 2) تحميل الذاكرة من data/memory.json في المستودع
//    — وإن كانت فارغة (بعد تصفير) تُبنى من الصفر من تاريخ شموع حقيقية فقط
// 3) لكل عملة: جلب شموع حقيقية + قرار النموذج + تقييم المفتوح وتسجيل الجديد
//    (فشل عملة يُتجاوز دون أي بديل افتراضي)
// 4) كتابة data/memory.json (الذاكرة الخام مع بطاقة ارتباط النموذج)
//    + data/MEMORY.md (السجل المقروء المرتبط بالنموذج)
// 5) يثبّت سير العمل الملفين — فيصبح سجل التثبيتات هو التاريخ الكامل للذاكرة

import { writeFileSync } from 'node:fs';
import { COINS } from '../lib/coins';
import { getKlines } from '../lib/binance';
import { computeAll } from '../lib/indicators';
import { decideAt, BUY_TH } from '../lib/engine';
import { learningProfileFor } from '../lib/learning';
import { MemoryStore } from '../lib/memory';

async function main() {
  const started = Date.now();

  // 1) مرجع بيتكوين أولاً — بلا قيم حقيقية للسوق المرجعي لا تحدث أي دورة
  const btcCandles = await getKlines('BTCUSDT', '15m', 500);
  const btcN = btcCandles.length;
  const btcDropPct =
    btcN > 6 && btcCandles[btcN - 7].c > 0
      ? ((btcCandles[btcN - 1].c - btcCandles[btcN - 7].c) / btcCandles[btcN - 7].c) * 100
      : undefined;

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
  for (const coin of COINS) {
    try {
      const candles =
        coin.symbol === 'BTCUSDT' ? btcCandles : await getKlines(coin.symbol, '15m', 500);
      if (candles.length < 80) throw new Error(`شموع غير كافية (${candles.length})`);
      const indicators = computeAll(candles);
      const signals = await MemoryStore.rawSignals(coin.symbol);
      const profile = learningProfileFor(coin.symbol, signals, true);
      const decision = decideAt(indicators, candles.length - 1, BUY_TH, {
        mult: profile.adopted ? profile.multipliers : null,
        btcDropPct: coin.symbol === 'BTCUSDT' ? undefined : btcDropPct,
      });
      await MemoryStore.updateCoin(coin.symbol, candles, indicators, decision);
      actions[decision.action] = (actions[decision.action] ?? 0) + 1;
      collected++;
    } catch (e) {
      // عملة بلا اتصال تُتجاوز هذه الدورة — لا بديل افتراضي ولا تخمين
      skipped.push(coin.symbol);
      console.warn(`[${coin.symbol}] تخطي الدورة: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (collected === 0) {
    throw new Error('فشل جلب بيانات حقيقية لكل العملات — لن تُحدَّث الذاكرة في هذه الدورة');
  }

  // 4+5) الحفظ الفوري ثم توليد السجل المقروء المرتبط بالنموذج
  await MemoryStore.flush();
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
      total: stats.total,
      wins: stats.wins,
      losses: stats.losses,
      neutral: stats.neutral,
      open: stats.open,
    })
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
