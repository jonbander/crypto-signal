// محرك التداول الورقي — بوابة المال الحقيقي
//
// يسجل كل تغيّر لحالة النموذج المدقق (بوابة الزخم · 4 ساعات) كما لو نُفّذ فعلياً:
// الدخول والخروج عند سعر إغلاق شمعة التغيير بالضبط، حتى لو فُتح التطبيق بعد أيام —
// لأن الواجهة تعيد بناء نقاط تغيّر الحالة من تاريخ الشموع الكامل (flips).
//
// قواعد الحساب (مطابقة لمنهجية التحقق في docs/validation-2026-12.md):
// - حجم مركز متكيف مع التقلب (4-10% من الرصيد — توازن التقلب، انظر حمايات الخبراء أدناه).
// - تكلفة تنفيذ 0.20% ذهاباً وإياباً (0.10% لكل جهة).
// - لا وقف خسارة ثابت: الخروج عند انعكاس الحالة فقط.
// - القرار عند إغلاق شمعة 4 ساعات فقط.
//
// التخزين: localStorage على الجهاز + تصدير/استيراد JSON احتياطياً.
// لا يُعاد بناء صفقات سابقة على بدء الحساب — العدّاد يبدأ من لحظة الإنشاء
// حتى يبقى القياس مستقبلياً نزيهالاً بلا انتقاء رجعي.
//
// تجربة أفق الرابح (A/B) — في هذا المحرك الورقي فقط (لا تلمس محرك التوصيات ولا
// البوابات): المجموعة الأساس (A) تسلك القاعدة الحالية حرفياً، والمجموعة التجريبية
// (B) تمنح الرابح فترة تمديد واحدة عند أول تغيير إلى FLAT وهو رابح. الوقف لم يُمَس.

import type { StrategyCoinView, StrategyFlipView } from '../components/types';

export const PAPER_FEES_PCT = 0.2; // ذهاباً وإياباً
export const PAPER_ALLOC_PCT = 10; // نسبة الرصيد لكل مركز عند تقلب وسيط (سقف الحجم)
export const PAPER_START_BALANCE = 10000; // الرصيد الورقي الابتدائي بالدولار
export const PAPER_TARGET_WINRATE = 80; // هدف معدل النجاح %
/**
 * بوابة أسابيع التداول الورقي قبل المال الحقيقي — 12 أسبوعاً (كانت 8):
 * مدت ممددة عمداً لأن بيانات التدريب التاريخية من Binance بينما التشغيل الحي قد
 * يمر عبر مرآة Binance أو Bybit عند انسداد خوادم التنفيذ — فالنافذة الأطول تعطي
 * عينة تغطي أدوار المصادر المختلفة وتحجب قراراً على إحصاءات صغيرة.
 */
export const PAPER_GATE_WEEKS = 12;
export const PAPER_MIN_SAMPLES = 5; // أدنى عدد صفقات لعرض إحصاء عملة (لا يكفي للتأهيل)
/**
 * معيار التأهيل للتداول الحقيقي: توقع صافٍ موجب + معامل ربح كافٍ + عينة معقولة.
 * نسبة النجاح معيار خاطئ لنموذج اتجاه (نسبة نجاحه المقاسة ~54% بأرباح كبيرة وخسائر صغيرة).
 */
export const PAPER_QUAL_MIN_TRADES = 30;
export const PAPER_QUAL_MIN_PF = 1.3;
export const PAPER_STORAGE_KEY = 'signal-paper-v1';

// ---------- تجربة أفق الرابح (A/B) — المحرك الورقي فقط ----------
/**
 * لماذا؟ الجذر المقيس في ذاكرة النموذج: اقتصاديات الرسوم — الرابح يُصرف عند أول
 * تغيير للحالة بينما الحركة تستطيع أبعد، والرسوم الثابتة 0.2% تلتهم الحافة
 * (التعادل يطلب دقة 65.2% أو رابح ×1.47 بنفس الدقة). التجربة تقيس المسار الثاني
 * بالميدان لا بالافتراض: هل أفق أطول للرابح يعيد التعادل؟
 *
 * التصميم في محرك انعكاس الحالة (لا هدف/وقف ثابتين هنا):
 * - المجموعة A (أساس): الخروج عند أول تغيير للحالة — القاعدة الحالية حرفياً.
 * - المجموعة B (تجربة): عند أول تغيير إلى FLAT والمركز رابح عنده → تعليق الإغلاق
 *   مرة واحدة فقط (extended=true) والخروج عند التغيير التالي مهما كان — أفق
 *   الرابح يتضاعف تقريباً (تغيّران بدل واحد).
 * - الوقف لم يُمَس في المجموعتين: الخاسر يخرج عند أول تغيير كما هو، والانعكاس
 *   للجهة المعاكسة يغلق دائماً حتى وهو رابح (خروج اتجاهي لا جني رابح).
 * - الإغلاق التقريبي بعد فجوة السجل يستثنى من التمديد (بلا أسعار دقيقة لإعادة البناء).
 * - التوزيع تبادلي صارم بترتيب فتح المراكز: عدد المراكز المفتوحة حتى الآن
 *   (المغلقة + المفتوحة) زوجي → A، فردي → B. بلا عشوائية ولا انتقاء رجعي،
 *   وقابل لإعادة البناء من السجل نفسه.
 * - المراكز والصفقات الأقدم من التجربة بلا علامة تُحتسب خارج المجموعتين.
 */
export const AB_EXPERIMENT = true;
export type PaperGroup = 'A' | 'B';

// ---------- حمايات الخبراء (مستوحاة من منظومة Protections في freqtrade) ----------
// الفكرة: النموذج المدقق يحدد *متى يدخل ويخرج*، والحمايات تحدد *متى لا يُسمح بدخول جديد*.
// لا حماية تلمس الخروج أو تعيد بناء الصفقات السابقة — فقياس النموذج يبقى نزيهًا كما تم اختباره.

/** إيقاف المراكز الجديدة عندما يهبط إجمالي الحساب عن قمته بهذه النسبة (MaxDrawdown) */
export const PROTECT_MAX_DRAWDOWN_PCT = 15;
/** استئناف المراكز الجديدة بعد تعافي الهبوط إلى دون هذه النسبة */
export const PROTECT_RESUME_DRAWDOWN_PCT = 10;
/** حارس الخسائر المتتالية: هذا العدد من الخسائر المتتالية على عملة يعطلها مؤقتاً (StoplossGuard) */
export const PROTECT_LOSS_STREAK = 2;
/** مدة تعطيل العملة بعد الخسائر المتتالية (ساعات) */
export const PROTECT_LOSS_STREAK_HOURS = 24;
/** تهدئة إعادة الدخول على العملة نفسها بعد إغلاق صفقة (ساعات — CooldownPeriod) */
export const PROTECT_REENTRY_COOLDOWN_HOURS = 8;
/** حجم المركز المستهدف كنسبة من الرصيد عند تقلب عند وسيطه */
export const ALLOC_TARGET_PCT = 10;
/** حدّا تكيّف حجم المركز — حجم أصغر في التقلب العالي وأكبر في الهادئ (توازن التقلب) */
export const ALLOC_MIN_PCT = 4;
export const ALLOC_MAX_PCT = 10;

export type PaperSide = 'LONG' | 'SHORT';

export interface PaperPosition {
  symbol: string;
  side: PaperSide;
  entryT: number;
  entryPrice: number;
  alloc: number; // المبلغ المخصص من الرصيد بالدولار
  group?: PaperGroup; // مجموعة تجربة أفق الرابح — ما قبل التجربة بلا علامة
  extended?: boolean; // مجموعة B: استُهلك تمديد أفق الرابح (تمديد واحد لكل مركز)
}

export interface PaperTrade {
  symbol: string;
  side: PaperSide;
  entryT: number;
  entryPrice: number;
  exitT: number;
  exitPrice: number;
  grossPct: number;
  netPct: number; // بعد التكلفة 0.20%
  bars: number; // مدة الاحتفاظ بعدد شموع 4 ساعات
  win: boolean;
  pnlUsd: number;
  approx?: boolean; // إغلاق تقريبي بعد فجوة في السجل
  group?: PaperGroup; // مجموعة التجربة — بلا علامة للصفقات الأقدم منها
  extended?: boolean; // صحيح إذا استخدم الرابح تمديد أفق التجربة (مجموعة B)
}

export interface PaperCoinStat {
  symbol: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  avgNetPct: number | null;
  pf: number | null;
  netSumPct: number;
  qualified: boolean; // مؤهلة للتداول الحقيقي: نجاح ≥ الهدف + عينة كافية
}

export interface PaperStats {
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  pf: number | null;
  avgNetPct: number | null;
  netSumPct: number;
  maxWinPct: number | null;
  maxLossPct: number | null;
  avgBars: number | null;
}

export interface PaperState {
  version: 1;
  startAt: number;
  balance: number; // الرصيد غير المستثمر
  positions: PaperPosition[];
  trades: PaperTrade[];
  lastFlipT: Record<string, number>; // آخر نقطة تغيير معالَجة لكل عملة
  /** قمة إجمالي الحساب (رصيد + مراكز) — أساس حماية أقصى تراجع. اختيارية لالتوافق مع الملفات القديمة */
  equityPeak?: number;
  /** حالة تعليق المراكز الجديدة (حماية أقصى تراجع). اختيارية لالتوافق مع الملفات القديمة */
  halted?: boolean;
  updatedAt: number;
}

export interface PaperSyncEvent {
  symbol: string;
  kind: 'open' | 'close' | 'approx-close' | 'block' | 'extend';
  text: string;
}

export interface PaperSyncResult {
  state: PaperState;
  events: PaperSyncEvent[];
}

const BAR_MS = 14_400_000; // شمعة 4 ساعات

// ---------- التخزين ----------

export function loadPaper(): PaperState | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PAPER_STORAGE_KEY);
    if (!raw) return null;
    return parseImportedPaper(raw);
  } catch {
    return null;
  }
}

export function savePaper(s: PaperState): void {
  if (typeof window === 'undefined') return;
  try {
    s.updatedAt = Date.now();
    window.localStorage.setItem(PAPER_STORAGE_KEY, JSON.stringify(s));
  } catch {
    // التخزين ممتلئ أو محجوب — الواجهة تعمل دون حفظ
  }
}

export function createPaper(now = Date.now()): PaperState {
  return {
    version: 1,
    startAt: now,
    balance: PAPER_START_BALANCE,
    positions: [],
    trades: [],
    lastFlipT: {},
    updatedAt: now,
  };
}

export function parseImportedPaper(raw: string): PaperState | null {
  try {
    const s = JSON.parse(raw) as PaperState;
    if (
      s &&
      s.version === 1 &&
      typeof s.startAt === 'number' &&
      isFinite(s.startAt) &&
      typeof s.balance === 'number' &&
      isFinite(s.balance) &&
      Array.isArray(s.positions) &&
      Array.isArray(s.trades) &&
      s.lastFlipT &&
      typeof s.lastFlipT === 'object'
    ) {
      return s;
    }
    return null;
  } catch {
    return null;
  }
}

// ---------- الحساب ----------

function grossPct(side: PaperSide, entry: number, exit: number): number {
  if (!(entry > 0) || !(exit > 0)) return 0;
  // الشورت على عقد خطي: العائد على القيمة الاسمية = (دخول - خروج) / دخول.
  // الصيغة القديمة entry/exit - 1 كانت تضخّم الربح عند الهبوط (-30% → +42.9%) وتقلّل الخسارة عند الصعود.
  return side === 'LONG' ? (exit / entry - 1) * 100 : ((entry - exit) / entry) * 100;
}

/** الربح/الخسارة غير المحقق % لمركز مفتوح عند السعر الحالي */
export function unrealizedPct(side: PaperSide, entry: number, price: number): number {
  return grossPct(side, entry, price);
}

/** الربح/الخسارة غير المحقق بالدولار لمركز مفتوح (قبل التكلفة) */
export function unrealizedUsd(p: PaperPosition, price: number): number {
  return (p.alloc * grossPct(p.side, p.entryPrice, price)) / 100;
}

const sideAr = (s: PaperSide) => (s === 'LONG' ? 'شراء' : 'بيع');

/**
 * مزامنة الحساب الورقي مع حالة النموذج الحالية.
 * تعيد بناء كل الصفقات التي حدثت منذ آخر مزامنة من نقاط التغيّر (flips)
 * بأسعار إغلاق الشموع الدقيقة — لا أسعار لحظية ولا تقديرات.
 */
export function reconcilePaper(
  prev: PaperState,
  coins: StrategyCoinView[],
  now = Date.now()
): PaperSyncResult {
  const state: PaperState = {
    ...prev,
    positions: prev.positions.map((p) => ({ ...p })),
    trades: [...prev.trades],
    lastFlipT: { ...prev.lastFlipT },
  };
  const events: PaperSyncEvent[] = [];

  // أسعار السوق الحالية لكل عملة — لتقييم المراكز المفتوحة بسعر السوق لا بسعر التكلفة
  const markPx = new Map<string, number>();
  for (const c of coins) if (c.ready && c.price > 0) markPx.set(c.symbol, c.price);

  /**
   * إجمالي الحساب (equity) عند اللحظة t = الرصيد غير المستثمر + المراكز المفتوحة.
   * المراكز تُقيَّم بسعر السوق الحالي عندما تكون t قريبة من الآن (مزامنة حية)،
   * وبسعر التكلفة عند إعادة بناء تاريخ بعيد (لا نملك سعر تلك اللحظة — لا نستخدم سعراً من المستقبل).
   */
  const equityAt = (t: number) => {
    const live = now - t <= 2 * BAR_MS;
    return (
      state.balance +
      state.positions.reduce((a, p) => {
        const px = live ? markPx.get(p.symbol) : undefined;
        return a + p.alloc + (px ? unrealizedUsd(p, px) : 0);
      }, 0)
    );
  };

  // قمة الحساب: ملفات قديمة بلا الحقل تبدأ من الأعلى بين الإجمالي الحالي ورأس المال الابتدائي
  if (state.equityPeak === undefined || !isFinite(state.equityPeak)) {
    state.equityPeak = Math.max(equityAt(now), PAPER_START_BALANCE);
  }

  /**
   * حماية أقصى تراجع بترجيح صريح (كما في MaxDrawdown Protection):
   * عند هبوط الحساب >= 15% عن قمته تُعلّق المراكز الجديدة، ولا تُستأنف إلا
   * بعد التعافي إلى <= 10% — حتى لا يتنقل الحساب بين حالتي حجب/سماح حول العتبة نفسها.
   */
  const drawdownBlock = (t: number): string | null => {
    const eq = equityAt(t);
    const peak = state.equityPeak ?? eq;
    if (peak <= 0) return null;
    const dd = ((peak - eq) / peak) * 100;
    if (state.halted) {
      if (dd <= PROTECT_RESUME_DRAWDOWN_PCT) {
        state.halted = false;
        events.push({
          symbol: '*',
          kind: 'block',
          text: `استئناف المراكز الجديدة: تعافى الحساب إلى ${dd.toFixed(1)}% دون عتبة الاستئناف`,
        });
        return null;
      }
      return `حماية التراجع نشطة: الحساب ${dd.toFixed(1)}% تحت قمته — مراكز جديدة معلّقة حتى التعافي دون ${PROTECT_RESUME_DRAWDOWN_PCT}%`;
    }
    if (dd >= PROTECT_MAX_DRAWDOWN_PCT) {
      state.halted = true;
      return `حماية التراجع: الحساب ${dd.toFixed(1)}% تحت قمته — تفعيل تعليق المراكز الجديدة حتى التعافي دون ${PROTECT_RESUME_DRAWDOWN_PCT}%`;
    }
    return null;
  };

  /** سلسلة خسائر متتالية على عملة + لحظة آخر خسارة فيها */
  const lossStreakOf = (symbol: string): { streak: number; lastLossT: number } => {
    let streak = 0;
    let lastLossT = 0;
    for (let i = state.trades.length - 1; i >= 0; i--) {
      const t = state.trades[i];
      if (t.symbol !== symbol) continue;
      if (t.win) break;
      streak++;
      lastLossT = Math.max(lastLossT, t.exitT);
    }
    return { streak, lastLossT };
  };

  const closeAt = (sym: string, price: number, exitT: number, approx: boolean) => {
    const idx = state.positions.findIndex((p) => p.symbol === sym);
    if (idx === -1) return;
    const pos = state.positions[idx];
    const g = grossPct(pos.side, pos.entryPrice, price);
    const net = g - PAPER_FEES_PCT;
    const pnl = (pos.alloc * net) / 100;
    state.balance += pos.alloc + pnl;
    state.trades.push({
      symbol: pos.symbol,
      side: pos.side,
      entryT: pos.entryT,
      entryPrice: pos.entryPrice,
      exitT,
      exitPrice: price,
      grossPct: g,
      netPct: net,
      bars: Math.max(1, Math.round((exitT - pos.entryT) / BAR_MS)),
      win: net > 0,
      pnlUsd: pnl,
      ...(approx ? { approx: true } : {}),
      ...(pos.group ? { group: pos.group } : {}),
      ...(pos.extended ? { extended: true } : {}),
    });
    state.positions.splice(idx, 1);
    // القمة تتحرك صعوداً فقط — لا تُخفض بعد خسارة
    state.equityPeak = Math.max(state.equityPeak ?? 0, equityAt(exitT));
    events.push({
      symbol: sym,
      kind: approx ? 'approx-close' : 'close',
      text: `إغلاق ${sideAr(pos.side)} ${sym.replace('USDT', '')} عند ${price.toPrecision(6)}${
        pos.group ? ` · مجموعة ${pos.group}` : ''
      }${approx ? ' (تقريبي — فجوة في السجل)' : ''} · ${net >= 0 ? '+' : ''}${net.toFixed(2)}%`,
    });
  };

  const openAt = (c: StrategyCoinView, side: PaperSide, price: number, t: number) => {
    if (state.positions.some((p) => p.symbol === c.symbol)) return;

    // --- الحمايات (تقيّد الدخول الجديد فقط ولا تلمس الخروج إطلاقاً) ---
    const dd = drawdownBlock(t);
    if (dd) {
      events.push({ symbol: c.symbol, kind: 'block', text: `حجب دخول ${c.symbol.replace('USDT', '')}: ${dd}` });
      return;
    }
    const { streak, lastLossT } = lossStreakOf(c.symbol);
    if (streak >= PROTECT_LOSS_STREAK && t - lastLossT < PROTECT_LOSS_STREAK_HOURS * 3_600_000) {
      events.push({
        symbol: c.symbol,
        kind: 'block',
        text: `حجب دخول ${c.symbol.replace('USDT', '')}: ${streak} خسائر متتالية — تعطيل مؤقت ${PROTECT_LOSS_STREAK_HOURS} ساعة (حارس الخسائر)`,
      });
      return;
    }
    const lastClose = [...state.trades].reverse().find((tr) => tr.symbol === c.symbol);
    if (
      lastClose &&
      t - lastClose.exitT < PROTECT_REENTRY_COOLDOWN_HOURS * 3_600_000
    ) {
      events.push({
        symbol: c.symbol,
        kind: 'block',
        text: `حجب دخول ${c.symbol.replace('USDT', '')}: تهدئة إعادة الدخول ${PROTECT_REENTRY_COOLDOWN_HOURS} ساعة بعد آخر إغلاق`,
      });
      return;
    }
    // --- بوابة أدلة الورقي: منع الدخول على عملة أدلتها الخاصة سالبة صافياً (بعد الرسوم) ---
    // القياس من صفقات الورقي نفسها فقط (نفس استراتيجية 4 ساعات — لا خلط أدلة محركات مختلفة).
    // ديناميكية: تعود العملة تلقائياً متى تحسّنت أدلتها — لا قائمة حجب يدوية ولا انتقاء رجعي.
    const adm = coinAdmission(state.trades.filter((tr) => tr.symbol === c.symbol));
    if (adm.blocked) {
      events.push({
        symbol: c.symbol,
        kind: 'block',
        text: `حجب دخول ${c.symbol.replace('USDT', '')}: أدلة الورقي سالبة صافياً (${adm.trades} صفقات · متوسط صافي ${(adm.avgNetPct ?? 0).toFixed(2)}% · PF ${adm.pf === null ? '—' : adm.pf.toFixed(2)}) — تعود تلقائياً عند تحسن الأدلة`,
      });
      return;
    }

    // --- حجم المركز بتوازن التقلب: نفس المخاطرة النقدية مهما تقلب العملة ---
    // نسبة = الهدف × (وسيط التقلب / التقلب الحالي) مقيّدة بحد أدنى وأعلى —
    // تقلب مضاعف → حجم نصف؛ تقلب هادئ → الحجم الأقصى. بلا قياس تقلب صالح يُستخدم الحجم الافتراضي.
    let allocPct = PAPER_ALLOC_PCT;
    if (isFinite(c.atrPct) && c.atrPct > 0 && isFinite(c.atrMedianPct) && c.atrMedianPct > 0) {
      allocPct = Math.min(
        ALLOC_MAX_PCT,
        Math.max(ALLOC_MIN_PCT, ALLOC_TARGET_PCT * (c.atrMedianPct / c.atrPct))
      );
    }
    // الحجم من إجمالي الحساب (لا من الرصيد المتبقي) — فلا يتغير الحجم بترتيب العملات ولا بعدد المراكز المفتوحة
    const alloc = Math.min(state.balance, (equityAt(t) * allocPct) / 100);
    if (alloc < 10) return; // رصيد متبقٍ غير كافٍ لمركز جديد
    // توزيع تجربة أفق الرابح: عدّاد المراكز المفتوحة حتى الآن (المغلقة + المفتوحة)
    // زوجي → A، فردي → B — تناوب صارم بترتيب التنفيذ الزمني الحقيقي (المرحلة 2)
    const group: PaperGroup =
      AB_EXPERIMENT && (state.trades.length + state.positions.length) % 2 === 1 ? 'B' : 'A';
    state.balance -= alloc;
    state.positions.push({ symbol: c.symbol, side, entryT: t, entryPrice: price, alloc, group });
    events.push({
      symbol: c.symbol,
      kind: 'open',
      text: `فتح ${sideAr(side)} ${c.symbol.replace('USDT', '')} عند ${price.toPrecision(6)} · حجم ${allocPct.toFixed(1)}% ($${alloc.toFixed(0)}) · مجموعة ${group}`,
    });
  };

  // المرحلة 1: لكل عملة — معالجة الفجوات فوراً وجمع نقاط التغيّر الجديدة (بلا تنفيذ بعد)
  const pending: Array<{ c: StrategyCoinView; f: StrategyFlipView }> = [];
  for (const c of coins) {
    const flips = Array.isArray(c.flips) ? [...c.flips].sort((a, b) => a.effT - b.effT) : [];
    const seen = state.lastFlipT[c.symbol];
    const hasSeen = typeof seen === 'number' && isFinite(seen);

    // فجوة: أقدم نقطة في السجل أبعد من آخر نقطة معالَجة — سقطت تغييرات من النافذة
    // (فُتح التطبيق بعد أكثر من 24 تغييراً) — مزامنة تقريبية بالسعر الحالي فقط
    if (hasSeen && flips.length > 0 && flips[0].effT > (seen as number)) {
      if (c.ready && c.price > 0) {
        const pos = state.positions.find((p) => p.symbol === c.symbol);
        if (pos && c.side === 'FLAT') {
          closeAt(c.symbol, c.price, now, true);
        } else if (pos && pos.side !== c.side) {
          closeAt(c.symbol, c.price, now, true);
          openAt(c, c.side === 'SHORT' ? 'SHORT' : 'LONG', c.price, now);
        } else if (!pos && c.side !== 'FLAT') {
          openAt(c, c.side === 'SHORT' ? 'SHORT' : 'LONG', c.price, now);
        }
      }
      const lastT = flips.length > 0 ? flips[flips.length - 1].effT : (seen as number);
      state.lastFlipT[c.symbol] = Math.max(lastT, seen as number);
      continue;
    }

    // خط الأساس عند أول مزامنة: آخر تغيير قبل بدء الحساب — لا صفقات رجعية،
    // وما بعد ذلك يُعاد بناؤه من نقاط التغيير بدقة في هذا الاستدعاء نفسه
    let cutoff = hasSeen ? (seen as number) : state.startAt;
    if (!hasSeen) {
      const base = flips.filter((f) => f.effT <= state.startAt);
      if (base.length > 0) cutoff = base[base.length - 1].effT;
    }
    for (const f of flips) {
      if (f.effT <= cutoff) continue;
      pending.push({ c, f });
      cutoff = f.effT;
    }
    state.lastFlipT[c.symbol] = cutoff;
  }

  // المرحلة 2: التنفيذ بترتيب زمني حقيقي عبر كل العملات (كان لكل عملة على حدة، فتختلف
  // الأرصدة وحماية التراجع حسب ترتيب العملات في المصفوفة لا حسب ترتيب وقوع الأحداث)
  pending.sort((a, b) => a.f.effT - b.f.effT || a.c.symbol.localeCompare(b.c.symbol));
  for (const { c, f } of pending) {
    if (f.side === 'FLAT') {
      // تجربة أفق الرابح: مجموعة B ومركز رابح عند أول تغيير إلى FLAT ولم يستهلك
      // تمديده → تعليق الإغلاق مرة واحدة والخروج عند التغيير التالي مهما كان.
      // الخاسر يغلق فوراً كما هو (الوقف لم يُمَس)، والانعكاس المعاكس يغلق دائماً
      // في فرع الحركة الاتجاهية أدناه، والإغلاق التقريبي بعد فجوة السجل يستثنى.
      const pos = state.positions.find((p) => p.symbol === c.symbol);
      if (
        AB_EXPERIMENT &&
        pos &&
        pos.group === 'B' &&
        !pos.extended &&
        grossPct(pos.side, pos.entryPrice, f.price) > 0
      ) {
        pos.extended = true;
        events.push({
          symbol: c.symbol,
          kind: 'extend',
          text: `تمديد أفق الرابح (مجموعة B): تعليق إغلاق ${sideAr(pos.side)} ${c.symbol.replace('USDT', '')} الرابح (+${grossPct(pos.side, pos.entryPrice, f.price).toFixed(2)}%) عند تغيير FLAT — الخروج عند التغيير التالي`,
        });
        continue;
      }
      closeAt(c.symbol, f.price, f.effT, false);
    } else {
      const pos = state.positions.find((p) => p.symbol === c.symbol);
      if (pos && pos.side !== f.side) closeAt(c.symbol, f.price, f.effT, false);
      openAt(c, f.side, f.price, f.effT);
    }
  }

  // القمة ترتفع أيضاً بالأرباح غير المحققة (تقييم بسعر السوق الآن)
  state.equityPeak = Math.max(state.equityPeak ?? 0, equityAt(now));

  state.updatedAt = now;
  return { state, events };
}

// ---------- الإحصاءات ----------

export function computeStats(trades: PaperTrade[]): PaperStats {
  const decided = trades.length;
  if (decided === 0) {
    return {
      trades: 0,
      wins: 0,
      losses: 0,
      winRatePct: null,
      pf: null,
      avgNetPct: null,
      netSumPct: 0,
      maxWinPct: null,
      maxLossPct: null,
      avgBars: null,
    };
  }
  let wins = 0;
  let sumW = 0;
  let sumL = 0;
  let sumNet = 0;
  let sumBars = 0;
  let maxW = -Infinity;
  let maxL = Infinity;
  for (const t of trades) {
    if (t.win) {
      wins++;
      sumW += t.netPct;
    } else {
      sumL += t.netPct;
    }
    sumNet += t.netPct;
    sumBars += t.bars;
    if (t.netPct > maxW) maxW = t.netPct;
    if (t.netPct < maxL) maxL = t.netPct;
  }
  return {
    trades: decided,
    wins,
    losses: decided - wins,
    winRatePct: (wins / decided) * 100,
    pf: sumL < 0 ? sumW / Math.abs(sumL) : null,
    avgNetPct: sumNet / decided,
    netSumPct: sumNet,
    maxWinPct: maxW === -Infinity ? null : maxW,
    maxLossPct: maxL === Infinity ? null : maxL,
    avgBars: sumBars / decided,
  };
}

/**
 * الذاكرة التراكمية: دقة النموذج لكل عملة من الصفقات الورقية المسجلة.
 * العملة «مؤهلة» عند معدل نجاح ≥ الهدف مع عينة كافية —
 * هذه هي القائمة المعتمدة لاحقاً للتداول الحقيقي.
 */
export function perCoinStats(trades: PaperTrade[]): PaperCoinStat[] {
  const bySym = new Map<string, PaperTrade[]>();
  for (const t of trades) {
    const arr = bySym.get(t.symbol) ?? [];
    arr.push(t);
    bySym.set(t.symbol, arr);
  }
  const out: PaperCoinStat[] = [];
  for (const [symbol, arr] of bySym) {
    const s = computeStats(arr);
    out.push({
      symbol,
      trades: s.trades,
      wins: s.wins,
      losses: s.losses,
      winRatePct: s.winRatePct,
      avgNetPct: s.avgNetPct,
      pf: s.pf,
      netSumPct: s.netSumPct,
      qualified:
        s.trades >= PAPER_QUAL_MIN_TRADES &&
        (s.avgNetPct ?? -1) > 0 &&
        (s.pf ?? 0) >= PAPER_QUAL_MIN_PF,
    });
  }
  return out.sort(
    (a, b) => (b.winRatePct ?? -1) - (a.winRatePct ?? -1) || b.trades - a.trades
  );
}

/**
 * بوابة أدلة الورقي لكل عملة (meta-labeling بمستوى الأداة):
 * تُحجب العملة عن دخول جديد عندما تكون أدلتها الخاصة من صفقاتها المغلقة سالبة صافياً
 * بعد الرسوم مع عينة كافية — المعيار نفسه الذي يتطلبه التأهيل للمال الحقيقي لكن بالاتجاه المعاكس:
 * لا ننتظر 30 صفقة لنقول «جيد»، نحتاج 5 فقط لنقول «الأدلة الحالية سلبية — لا دخول جديد».
 * الحجب ديناميكي: أي تحسن في الأدلة يعيد فتح العملة تلقائياً دون تدخل.
 */
export interface CoinAdmission {
  blocked: boolean;
  trades: number;
  avgNetPct: number | null;
  pf: number | null;
}

export function coinAdmission(trades: PaperTrade[], minTrades = PAPER_MIN_SAMPLES): CoinAdmission {
  const s = computeStats(trades);
  const pfBad = s.pf !== null && s.pf < 1;
  const blocked = s.trades >= minTrades && (s.avgNetPct ?? 0) < 0 && pfBad;
  return { blocked, trades: s.trades, avgNetPct: s.avgNetPct, pf: s.pf };
}

/**
 * إحصاءات كل مجموعة في تجربة أفق الرابح من الصفقات المغلقة.
 * الصفقات بلا علامة (ما قبل تفعيل التجربة) تُحتسب خارج المجموعتين —
 * فتبقى مقارنة A/B نظيفة على العينة المتولدة بعد التفعيل فقط.
 */
export interface PaperGroupStat {
  group: PaperGroup;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  pf: number | null;
  avgNetPct: number | null;
  netSumPct: number; // الصافي التراكمي % — الأثر الصافي للمجموعة
  avgBars: number | null;
  extendedTrades: number; // صفقات استخدمت التمديد (مجموعة B)
}

export function groupStats(
  trades: PaperTrade[]
): { A: PaperGroupStat | null; B: PaperGroupStat | null; untagged: number } {
  const build = (group: PaperGroup): PaperGroupStat | null => {
    const arr = trades.filter((t) => t.group === group);
    if (arr.length === 0) return null;
    const s = computeStats(arr);
    return {
      group,
      trades: s.trades,
      wins: s.wins,
      losses: s.losses,
      winRatePct: s.winRatePct,
      pf: s.pf,
      avgNetPct: s.avgNetPct,
      netSumPct: s.netSumPct,
      avgBars: s.avgBars,
      extendedTrades: arr.filter((t) => t.extended === true).length,
    };
  };
  return {
    A: build('A'),
    B: build('B'),
    untagged: trades.filter((t) => t.group !== 'A' && t.group !== 'B').length,
  };
}

/** منحنى الرصيد الزمني من الصفقات المغلقة (ترتيب زمني للإغلاق) */
export function equityPoints(
  startAt: number,
  startBalance: number,
  trades: PaperTrade[]
): Array<{ t: number; v: number }> {
  const pts: Array<{ t: number; v: number }> = [{ t: startAt, v: startBalance }];
  let v = startBalance;
  for (const t of [...trades].sort((a, b) => a.exitT - b.exitT)) {
    v += t.pnlUsd;
    pts.push({ t: t.exitT, v });
  }
  return pts;
}
