// عامل المزامنة التلقائي للتداول الورقي — يعمل على GitHub Actions كل ساعة بلا تدخل بشري
// ولا يحتاج فتح التطبيق إطلاقاً.
//
// يسلك المسار نفسه الذي تسلكه الواجهة حرفياً:
// 1) جلب تاريخ شموع 4 ساعات المغلقة من Binance (get4hHistory — بنفس المصدر والاحتياطات)
// 2) حساب حالة النموذج المدقق ونقاط تغيّره (computeValidatedState → flips)
// 3) تمرير flips إلى محرك الورقي ذاته المستخدم في التطبيق (reconcilePaper في lib/paper.ts)
//    فتُسجّل الصفقات بسعر إغلاق شمعة التغيير بدقة — لا أسعار لحظية ولا صفقات رجعية.
//
// تجربة أفق الرابح (A/B) تعمل داخل المحرك الورقي نفسه (lib/paper.ts) — هذا العامل
// يقيس فقط: ملخص التثبيت وملخص الخطوة يعرضان نتائج كل مجموعة (A أساس / B تجربة)
// حتى تُقرأ المقارنة من سجل التثبيتات مباشرة دورة بعد دورة.
//
// الحالة المرجعية: data/paper-state.json في المستودع. كل مزامنة تحدّثه وتُثبّت في commit
// جديد، فيصبح سجل التثبيتات هو سجل الحياة الكامل للحساب الورقي — وهو ذاته إثبات
// «تشغيل 12 أسبوعاً بلا تدخل» المطلوب في بوابة المرحلة 5.
//
// أول تشغيل (بلا ملف حالة) يثبّت خط الأساس من حالة النموذج لحظة البدء تماماً كزر
// «بدء التداول الورقي» في الواجهة: العدّاد يبدأ من لحظة الإنشاء وما قبلها لا يُحسب.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { COINS } from '../lib/coins';
import { computeValidatedState, get4hHistory } from '../lib/strategy';
import {
  createPaper,
  parseImportedPaper,
  reconcilePaper,
  computeStats,
  groupStats,
  PAPER_START_BALANCE,
  PAPER_TARGET_WINRATE,
  PAPER_GATE_WEEKS,
  type PaperGroupStat,
  type PaperState,
} from '../lib/paper';
import type { StrategyCoinView } from '../components/types';

const STATE_PATH = process.env.PAPER_STATE_PATH ?? 'data/paper-state.json';

// بيئات Node الأقدم قد ترفض خيار cache في fetch — نزيله داخل العامل فقط
// (المزامنة استدعاء حيّ واحد فلا تخزين مطلوب أصلاً)
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const rest = { ...(init ?? {}) } as Record<string, unknown>;
  delete rest.cache;
  return realFetch(input, rest as RequestInit);
}) as typeof fetch;

/** تمثيل ثابت لأي قيمة — للمقارنة الحرفية بين الحالتين مهما تغيّر ترتيب المفاتيح */
function canon(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  const o = v as Record<string, unknown>;
  return (
    '{' +
    Object.keys(o)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canon(o[k]))
      .join(',') +
    '}'
  );
}

const withoutStamp = (s: PaperState) => {
  const { updatedAt: _u, ...rest } = s;
  return rest;
};

/** مقطع مجموعة واحد في ملخص التثبيت — ASCII آمن: t الصفقات w الرابحة pf المعامل net الصافي التراكمي % */
function groupSegment(g: PaperGroupStat | null): string {
  if (!g) return 't0';
  const gpf = g.pf === null ? 'NA' : g.pf.toFixed(2);
  const net = (g.netSumPct >= 0 ? '+' : '') + g.netSumPct.toFixed(2);
  return `t${g.trades} w${g.wins} pf${gpf} net${net}`;
}

/** سطر ملخص ASCII آمن لعنوان التثبيت */
function summaryLine(
  eventsCount: number,
  trades: number,
  winRatePct: number | null,
  pf: number | null,
  balance: number,
  equity: number,
  positions: number,
  changed: boolean,
  groups: { A: PaperGroupStat | null; B: PaperGroupStat | null; untagged: number }
): string {
  const wr = winRatePct === null ? 'NA' : winRatePct.toFixed(1);
  const p = pf === null ? 'NA' : pf.toFixed(2);
  const raw = `ev=${eventsCount} trades=${trades} wr=${wr} pf=${p} eq=${equity.toFixed(2)} bal=${balance.toFixed(2)} pos=${positions} gA=${groupSegment(groups.A)} gB=${groupSegment(groups.B)} changed=${changed ? 'yes' : 'no'}`;
  return raw.replace(/[^A-Za-z0-9._=%+ -]/g, '');
}

async function main(): Promise<void> {
  const now = Date.now();
  console.log(`=== مزامنة التداول الورقي — ${new Date(now).toISOString()} ===`);
  const srcCount: Record<string, number> = {};

  // 1+2) حالة النموذج لكل العملات — نفس منطق /api/strategy حرفياً
  const results = await Promise.all(
    COINS.map(async (coin): Promise<StrategyCoinView | null> => {
      try {
        const { candles, source } = await get4hHistory(coin);
        if (source === 'none' || candles.length === 0) {
          console.warn(`[${coin.symbol}] بلا بيانات شموع — تُتجاهل في هذه المزامنة`);
          return null;
        }
        if (source === 'stale') {
          // استمرارية الحساب أولوية هنا: نقاط التغيّر القديمة تُستخدم لإدارة المراكز القائمة
          // فقط مع تحذير صريح بأنها قد لا تعكس آخر إغلاق 4 ساعات — لا تُمرّ بصمت أبداً
          console.warn(
            `[${coin.symbol}] بيانات نظام 4 ساعات قديمة (stale) — تُستخدم لاستمرارية الحساب وقد لا تعكس آخر إغلاق`
          );
        }
        srcCount[source] = (srcCount[source] ?? 0) + 1;
        const st = computeValidatedState(coin, candles);
        console.log(
          `[${coin.symbol}] جاهزة: ${st.bars} شمعة · الحالة ${st.side} · نقاط التغيّر ${st.flips.length}`
        );
        return { ...st, nameAr: coin.nameAr, decimals: coin.decimals, error: null };
      } catch (e) {
        console.warn(`[${coin.symbol}] تعذر حساب الحالة: ${String(e)}`);
        return null;
      }
    })
  );
  const coins = results.filter((c): c is StrategyCoinView => c !== null);
  console.log(
    `حالة بيانات نظام 4 ساعات: ` +
      Object.entries(srcCount)
        .map(([k, v]) => `${k}×${v}`)
        .join(' · ')
  );
  if (coins.length === 0) {
    throw new Error('فشل جلب البيانات لكل العملات — لن تُعدّل الحالة في هذا التشغيل');
  }

  // 3) الحالة السابقة من المستودع — أو حساب جديد بخط أساس لحظة الآن (لا صفقات رجعية)
  const absPath = resolve(process.cwd(), STATE_PATH);
  let prev: PaperState | null = null;
  if (existsSync(absPath)) {
    prev = parseImportedPaper(readFileSync(absPath, 'utf8'));
    if (!prev) {
      throw new Error('ملف الحالة موجود لكنه غير صالح — إيقاف لتفادي الكتابة فوق سجل سليم');
    }
  }
  const baseline = prev ?? createPaper(now);
  const { state, events } = reconcilePaper(baseline, coins, now);

  const stats = computeStats(state.trades);
  const groups = groupStats(state.trades);
  const changed = prev ? canon(withoutStamp(prev)) !== canon(withoutStamp(state)) : true;

  // الإجمالي الحقيقي للحساب (equity) = الرصيد غير المستثمر + رأس المال المقيَّد في المراكز
  // المفتوحة. عرض «الرصيد الحر» وحده في عنوان المزامنة ضلّل قراءة الخسارة: انخفاضه
  // معظمه نقل مال إلى مركز جديد لا خسارة. المراكز هنا عند التكلفة؛ الحركة غير المحققة
  // تظهر في السجل عند الإغلاق الفعلي.
  const equity = state.balance + state.positions.reduce((a, p) => a + p.alloc, 0);

  // كتابة الحالة دائماً — الطابع الزمني يتجدد فتظهر كل مزامنة في سجل التثبيتات
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, JSON.stringify(state, null, 2) + '\n', 'utf8');

  for (const ev of events) console.log(`حركة: ${ev.text}`);
  const wr = stats.winRatePct === null ? '—' : `${stats.winRatePct.toFixed(1)}%`;
  console.log(
    `الحالة: ${stats.trades} صفقة مغلقة (نجاح ${wr}) · الإجمالي $${equity.toFixed(2)} · رصيد حر $${state.balance.toFixed(2)} · ` +
      `${state.positions.length} مراكز مفتوحة · بدأ الحساب ${new Date(state.startAt).toISOString()}`
  );
  const gLog = (label: string, g: PaperGroupStat | null) =>
    g
      ? `${label}: ${g.trades} صفقة · نجاح ${(g.winRatePct ?? 0).toFixed(1)}% · PF ${g.pf === null ? '—' : g.pf.toFixed(2)} · صافي ${(g.netSumPct >= 0 ? '+' : '') + g.netSumPct.toFixed(2)}%`
      : `${label}: لا صفقات بعد`;
  console.log(`تجربة أفق الرابح — ${gLog('المجموعة A (أساس)', groups.A)} | ${gLog('المجموعة B (تجربة)', groups.B)} | خارج المجموعتين ${groups.untagged}`);
  console.log(`تغيير حقيقي في الحالة: ${changed ? 'نعم' : 'لا (طابع زمني فقط)'}`);

  // ملخّص لعنوان التثبيت في GitHub Actions
  const ghOut = process.env.GITHUB_OUTPUT;
  if (ghOut) {
    appendFileSync(
      ghOut,
      'summary=' +
        summaryLine(
          events.length,
          stats.trades,
          stats.winRatePct,
          stats.pf,
          state.balance,
          equity,
          state.positions.length,
          changed,
          groups
        ) +
        '\n'
    );
  }
  const gSum = (label: string, g: PaperGroupStat | null) =>
    g
      ? `- ${label}: ${g.trades} صفقة (رابحة ${g.wins} · خاسرة ${g.losses}) · نجاح ${
          g.winRatePct === null ? '—' : g.winRatePct.toFixed(1) + '%'
        } · PF ${g.pf === null ? '—' : g.pf.toFixed(2)} · الصافي التراكمي ${
          (g.netSumPct >= 0 ? '+' : '') + g.netSumPct.toFixed(2)
        }% · متوسط الأفق ${g.avgBars === null ? '—' : g.avgBars.toFixed(1) + ' شمعة'}${
          g.extendedTrades > 0 ? ` · استخدمت التمديد ${g.extendedTrades} صفقة` : ''
        }`
      : `- ${label}: لا صفقات مغلقة بعد`;
  const ghSum = process.env.GITHUB_STEP_SUMMARY;
  if (ghSum) {
    appendFileSync(
      ghSum,
      [
        '## الحساب الورقي — أحدث مزامنة',
        '',
        `- العملات المعالجة: ${coins.length} من ${COINS.length}`,
        `- الصفقات المغلقة: ${stats.trades} (نجاح ${wr} · PF ${stats.pf === null ? '—' : stats.pf.toFixed(2)})`,
        `- الإجمالي (رصيد + مراكز مقيَّدة): $${equity.toFixed(2)} من $${PAPER_START_BALANCE.toLocaleString('en-US')}`,
        `- الرصيد الحر (غير المستثمر): $${state.balance.toFixed(2)}`,
        `- مراكز مفتوحة: ${state.positions.length}`,
        `- حركات هذه المزامنة: ${events.length}`,
        `- الهدف المعتمد: نجاح ≥ ${PAPER_TARGET_WINRATE}% خلال ${PAPER_GATE_WEEKS} أسابيع — القياس يجري تلقائياً بلا تدخل`,
        '',
        '### تجربة أفق الرابح (A/B) — المقارنة المباشرة',
        gSum('المجموعة A (أساس — القاعدة الحالية)', groups.A),
        gSum('المجموعة B (تجربة — أفق الرابح أطول بتمديد واحد)', groups.B),
        `- خارج المجموعتين (صفقات ما قبل التجربة): ${groups.untagged}`,
        '- قراءة النتيجة: إذا تفوقت B صافياً على A عبر عينة كافية فأفق أطول للرابح يعوض اقتصاديات الرسوم — وإلا فالقاعدة الحالية أدل.',
        '',
      ].join('\n') + '\n'
    );
  }
}

main().catch((e) => {
  console.error('فشلت المزامنة:', String(e));
  process.exit(1);
});
