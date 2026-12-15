// محرك التداول الورقي — بوابة المال الحقيقي
//
// يسجّل كل تغيّر لحالة النموذج المدقق (بوابة الزخم · 4 ساعات) كما لو نُفِّذ فعلياً:
// الدخول والخروج عند سعر إغلاق شمعة التغيير بالضبط، حتى لو فُتح التطبيق بعد أيام —
// لأن الواجهة تعيد بناء نقاط تغيّر الحالة من تاريخ الشموع الكامل (flips).
//
// قواعد الحساب (مطابقة لمنهجية التحقق في docs/validation-2026-12.md):
// - 10% من الرصيد لكل مركز (الحد الأقصى النظري 80% مع 8 عملات).
// - تكلفة تنفيذ 0.20% ذهاباً وإياباً (0.10% لكل جهة).
// - لا وقف خسارة ثابت: الخروج عند انعكاس الحالة فقط.
// - القرار عند إغلاق شمعة 4 ساعات فقط.
//
// التخزين: localStorage على الجهاز + تصدير/استيراد JSON احتياطياً.
// لا يُعاد بناء صفقات سابقة على بدء الحساب — العدّاد يبدأ من لحظة الإنشاء
// حتى يبقى القياس مستقبلياً نزيهالاً بلا انتقاء رجعي.

import type { StrategyCoinView } from '../components/types';

export const PAPER_FEES_PCT = 0.2; // ذهاباً وإياباً
export const PAPER_ALLOC_PCT = 10; // نسبة الرصيد لكل مركز
export const PAPER_START_BALANCE = 10000; // الرصيد الورقي الابتدائي بالدولار
export const PAPER_TARGET_WINRATE = 80; // هدف معدل النجاح %
export const PAPER_GATE_WEEKS = 8; // بوابة أسابيع التداول الورقي قبل المال الحقيقي
export const PAPER_MIN_SAMPLES = 5; // أدنى عدد صفقات لاعتماد إحصاء عملة
export const PAPER_STORAGE_KEY = 'signal-paper-v1';

export type PaperSide = 'LONG' | 'SHORT';

export interface PaperPosition {
  symbol: string;
  side: PaperSide;
  entryT: number;
  entryPrice: number;
  alloc: number; // المبلغ المخصص من الرصيد بالدولار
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
  updatedAt: number;
}

export interface PaperSyncEvent {
  symbol: string;
  kind: 'open' | 'close' | 'approx-close';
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
  return side === 'LONG' ? (exit / entry - 1) * 100 : (entry / exit - 1) * 100;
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
    });
    state.positions.splice(idx, 1);
    events.push({
      symbol: sym,
      kind: approx ? 'approx-close' : 'close',
      text: `إغلاق ${sideAr(pos.side)} ${sym.replace('USDT', '')} عند ${price.toPrecision(6)}${
        approx ? ' (تقريبي — فجوة في السجل)' : ''
      } · ${net >= 0 ? '+' : ''}${net.toFixed(2)}%`,
    });
  };

  const openAt = (c: StrategyCoinView, side: PaperSide, price: number, t: number) => {
    if (state.positions.some((p) => p.symbol === c.symbol)) return;
    const alloc = (state.balance * PAPER_ALLOC_PCT) / 100;
    if (alloc < 10) return; // رصيد متبقٍ غير كافٍ لمركز جديد
    state.balance -= alloc;
    state.positions.push({ symbol: c.symbol, side, entryT: t, entryPrice: price, alloc });
    events.push({
      symbol: c.symbol,
      kind: 'open',
      text: `فتح ${sideAr(side)} ${c.symbol.replace('USDT', '')} عند ${price.toPrecision(6)}`,
    });
  };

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
      if (f.side === 'FLAT') {
        closeAt(c.symbol, f.price, f.effT, false);
      } else {
        const pos = state.positions.find((p) => p.symbol === c.symbol);
        if (pos && pos.side !== f.side) closeAt(c.symbol, f.price, f.effT, false);
        openAt(c, f.side, f.price, f.effT);
      }
      cutoff = f.effT;
    }
    state.lastFlipT[c.symbol] = cutoff;
  }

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
      qualified: (s.winRatePct ?? 0) >= PAPER_TARGET_WINRATE && s.trades >= PAPER_MIN_SAMPLES,
    });
  }
  return out.sort(
    (a, b) => (b.winRatePct ?? -1) - (a.winRatePct ?? -1) || b.trades - a.trades
  );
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
