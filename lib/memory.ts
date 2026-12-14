import { promises as fs } from 'fs';
import path from 'path';
import type { Candle, Indicators } from './indicators';
import { computeAll } from './indicators';
import { decideAt, type Decision, type Verdict } from './engine';
import { getKlines } from './binance';
import { COINS } from './coins';
import { applyLossMemory, recordOutcome, sanitizeMemory, type LearningContext, type LearningMemory } from './learning-memory.mjs';

/**
 * الذاكرة المتراكمة للنموذج:
 * - كل إشارة شراء/بيع تُسجَّل لحظة صدورها (دخول / هدف / وقف / ثقة)
 * - تُقيَّم لاحقاً من حركة السعر الفعلية على مدى 8 شموع (ساعتين على إطار 15 دقيقة)
 * - دقة العملة = نسبة الإشارات الصحيحة -> تُحوّل إلى درجة ثقة (trust)
 *   تعدّل ثقة الإشارات القادمة على العملة نفسها
 */

export type SignalStatus = 'open' | 'win' | 'loss' | 'neutral';

export interface MemSignal {
  id: string;
  symbol: string;
  action: 'BUY' | 'SELL';
  time: number;
  entry: number;
  target: number;
  stop: number;
  conf: number; // ثقة لحظة الإصدار
  status: SignalStatus;
  exitTime?: number;
  exitPrice?: number;
  pnlPct?: number;
  reason?: string;
  context?: LearningContext;
}

export interface CoinMemory {
  lastAction: string; // آخر حالة للنموذج (لتفادي تكرار الإشارة)
  signals: MemSignal[];
}

export interface MemoryFile {
  version: 1;
  updatedAt: number;
  coins: Record<string, CoinMemory>;
}

const DATA_DIR = path.join(process.cwd(), 'data');
const FILE = path.join(DATA_DIR, 'memory.json');
const LEARNING_FILE = path.join(DATA_DIR, 'learning-memory.json');
let learningData: LearningMemory = { version: 1, updatedAt: 0, records: [] };
let learningLoaded: Promise<void> | null = null;

async function ensureLearningMemory() {
  if (learningLoaded) return learningLoaded;
  learningLoaded = (async () => {
    try { learningData = sanitizeMemory(JSON.parse(await fs.readFile(LEARNING_FILE, 'utf8'))); }
    catch { learningData = { version: 1, updatedAt: Date.now(), records: [] }; }
  })();
  await learningLoaded;
}

async function persistLearningMemory() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(LEARNING_FILE, JSON.stringify(learningData), 'utf8');
}

function contextAt(dec: Decision, ind: Indicators, i: number): LearningContext {
  const atr = ind.atr14[i];
  const priorAtr = i >= 14 ? ind.atr14[i - 14] : NaN;
  const atrRatio = Number.isFinite(atr) && Number.isFinite(priorAtr) && priorAtr > 0 ? atr / priorAtr : 1;
  const close = ind.close[i], sma50 = ind.sma50[i], roc = ind.roc10[i];
  return {
    score: dec.score, agreement: dec.agreement, atrRatio,
    trend: Number.isFinite(sma50) ? (close >= sma50 ? 'up' : 'down') : 'unknown',
    momentum: Number.isFinite(roc) ? (roc >= 0 ? 'positive' : 'negative') : 'unknown',
    action: dec.action,
  };
}

async function absorbResolvedSignals(signals: MemSignal[]) {
  await ensureLearningMemory();
  let changed = false;
  for (const sig of signals) {
    if (sig.status === 'open') continue;
    const before = learningData.records.length;
    learningData = recordOutcome(learningData, sig as Parameters<typeof recordOutcome>[1]);
    if (learningData.records.length !== before) changed = true;
  }
  if (changed) await persistLearningMemory();
}
const MAX_SIGNALS_PER_COIN = 300;
const HORIZON = 8; // شموع متابعة النتيجة (8 × 15 دقيقة = ساعتان)
const MONITOR_INTERVAL = '15m';
const KLINE_LIMIT = 500;
const INTERVAL_MS_15 = 900_000; // 15 دقيقة
const COOLDOWN_MS = 3 * INTERVAL_MS_15; // تهدئة بين الإشارات (45 دقيقة)

let data: MemoryFile | null = null;
let bootstrapping: Promise<void> | null = null;
let lastSave = 0;
let saveQueued: Promise<void> | null = null;

async function persist(force = false) {
  if (!data) return;
  const now = Date.now();
  if (!force && now - lastSave < 10_000) {
    if (!saveQueued) {
      saveQueued = new Promise((res) =>
        setTimeout(() => {
          saveQueued = null;
          void persist(true).then(res);
        }, 10_000)
      );
    }
    return;
  }
  lastSave = now;
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(FILE, JSON.stringify(data), 'utf8');
}

function evaluateSignalFromCandles(sig: MemSignal, candles: Candle[]): MemSignal {
  if (sig.status !== 'open') return sig;
  const horizonEnd = sig.time + HORIZON * INTERVAL_MS_15;
  let updated: MemSignal = sig;
  // ابحث عن الشموع التالية للإشارة ضمن أفق المتابعة
  for (let j = 0; j < candles.length; j++) {
    const cd = candles[j];
    if (cd.t <= sig.time) continue;
    if (cd.t > horizonEnd) break;
    if (sig.action === 'BUY') {
      // If a candle touches both target and stop, resolve conservatively as a stop loss.
      if (cd.h >= sig.target && cd.l <= sig.stop) {
        updated = { ...sig, status: 'loss', exitTime: cd.t, exitPrice: sig.stop, pnlPct: ((sig.stop - sig.entry) / sig.entry) * 100, reason: 'stop_hit_same_candle' };
        return updated;
      }
      if (cd.h >= sig.target) {
        updated = { ...sig, status: 'win', exitTime: cd.t, exitPrice: sig.target, pnlPct: ((sig.target - sig.entry) / sig.entry) * 100 * (sig.action === 'BUY' ? 1 : -1) };
        return updated;
      }
      if (cd.l <= sig.stop) {
        updated = { ...sig, status: 'loss', exitTime: cd.t, exitPrice: sig.stop, pnlPct: ((sig.stop - sig.entry) / sig.entry) * 100 * (sig.action === 'BUY' ? 1 : -1), reason: 'stop_hit' };
        return updated;
      }
    } else {
      // Same-bar target/stop ambiguity is pessimistically treated as a loss.
      if (cd.l <= sig.target && cd.h >= sig.stop) {
        updated = { ...sig, status: 'loss', exitTime: cd.t, exitPrice: sig.stop, pnlPct: ((sig.stop - sig.entry) / sig.entry) * -100, reason: 'stop_hit_same_candle' };
        return updated;
      }
      if (cd.l <= sig.target) {
        updated = { ...sig, status: 'win', exitTime: cd.t, exitPrice: sig.target, pnlPct: ((sig.target - sig.entry) / sig.entry) * 100 * (sig.action === 'BUY' ? 1 : -1) };
        return updated;
      }
      if (cd.h >= sig.stop) {
        updated = { ...sig, status: 'loss', exitTime: cd.t, exitPrice: sig.stop, pnlPct: ((sig.stop - sig.entry) / sig.entry) * 100 * (sig.action === 'BUY' ? 1 : -1), reason: 'stop_hit' };
        return updated;
      }
    }
  }
  // انتهى أفق المتابعة دون لمس الهدف أو الوقف -> خروج عند آخر شمعة في الأفق
  let exitCandle: Candle | null = null;
  for (const cd of candles) {
    if (cd.t > sig.time && cd.t <= horizonEnd) exitCandle = cd;
  }
  if (exitCandle) {
    const dir = sig.action === 'BUY' ? 1 : -1;
    const pnl = ((exitCandle.c - sig.entry) / sig.entry) * 100 * dir;
    const status: SignalStatus = pnl >= 0.4 ? 'win' : pnl <= -0.4 ? 'loss' : 'neutral';
    return { ...sig, status, exitTime: exitCandle.t, exitPrice: exitCandle.c, pnlPct: pnl, reason: status === 'loss' ? 'horizon_expiry_loss' : status === 'win' ? 'horizon_expiry_win' : 'horizon_expiry_neutral' };
  }
  // أفق المتابعة لم يكتمل بعد -> تبقى مفتوحة
  return sig;
}

function statsOfCoin(mem: CoinMemory) {
  const total = mem.signals.length;
  const open = mem.signals.filter((s) => s.status === 'open').length;
  const wins = mem.signals.filter((s) => s.status === 'win').length;
  const losses = mem.signals.filter((s) => s.status === 'loss').length;
  const neutral = mem.signals.filter((s) => s.status === 'neutral').length;
  const decided = wins + losses;
  const accuracy = decided > 0 ? wins / decided : null;
  const trust = decided >= 5 && accuracy !== null ? Math.min(1.4, Math.max(0.6, 0.6 + accuracy * 0.8)) : 1.0;
  return { total, open, wins, losses, neutral, accuracy, trust, decided };
}

export class MemoryStore {
  /** تحميل الذاكرة، وإنشاءها أول مرة عبر مسح تاريخ 500 شمعة لكل عملة */
  static async ready(): Promise<MemoryFile> {
    if (data) return data;
    if (bootstrapping) {
      await bootstrapping;
      return data as MemoryFile;
    }
    bootstrapping = (async () => {
      await fs.mkdir(DATA_DIR, { recursive: true });
      await ensureLearningMemory();
      let loaded = false;
      try {
        const raw = await fs.readFile(FILE, 'utf8');
        const parsed = JSON.parse(raw) as MemoryFile;
        if (parsed && parsed.version === 1 && parsed.coins) {
          data = parsed;
          loaded = true;
        }
      } catch {
        loaded = false;
      }
      if (!loaded) {
        data = { version: 1, updatedAt: Date.now(), coins: {} };
        await this.backfillAll();
        await persist(true);
      }
      for (const mem of Object.values(data!.coins)) await absorbResolvedSignals(mem.signals);
    })();
    await bootstrapping;
    bootstrapping = null;
    return data as MemoryFile;
  }

  /** إعادة بناء الذاكرة من التاريخ (تشغيل أولي أو تصفير) */
  static async backfillAll() {
    if (!data) data = { version: 1, updatedAt: Date.now(), coins: {} };
    for (const coin of COINS) {
      try {
        const { candles, source } = await getKlines(coin.symbol, MONITOR_INTERVAL, KLINE_LIMIT);
        if (source === 'live') this.backfillCoin(coin.symbol, candles);
      } catch {
        // تجاهل العملة عند فشل الجلب
      }
    }
    data.updatedAt = Date.now();
  }

  private static backfillCoin(symbol: string, candles: Candle[]) {
    const mem: CoinMemory = { lastAction: 'WAIT', signals: [] };
    const ind = computeAll(candles);
    let lastAction: Verdict = 'WAIT';
    let lastSigTime = 0;
    for (let i = 80; i < candles.length; i++) {
      const dec = decideAt(ind, i);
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
          reason: dec.reasons.find((r) => !r.startsWith('تقلب')) ?? '',
          context: contextAt(dec, ind, i),
        };
        mem.signals.push(evaluateSignalFromCandles(sig, candles));
        lastSigTime = candles[i].t;
      }
      lastAction = dec.action;
    }
    mem.lastAction = lastAction;
    if (mem.signals.length > MAX_SIGNALS_PER_COIN) {
      mem.signals = mem.signals.slice(-MAX_SIGNALS_PER_COIN);
    }
    data!.coins[symbol] = mem;
  }

  /**
   * تحديث لحظي: تقييم الإشارات المفتوحة + تسجيل إشارة جديدة عند تغيّر الحالة
   */
  static async updateCoin(
    symbol: string,
    candles: Candle[],
    ind: Indicators,
    dec: Decision,
    source: 'live' | 'sim' = 'live'
  ): Promise<{ lastAction: string; stats: ReturnType<typeof statsOfCoin>; learning: ReturnType<typeof applyLossMemory> }> {
    const mem = await this.coinMem(symbol);
    const currentContext = contextAt(dec, ind, candles.length - 1);
    const learning = applyLossMemory(learningData, { symbol, action: dec.action, context: currentContext });
    if (source === 'sim') return { lastAction: mem.lastAction, stats: statsOfCoin(mem), learning };
    // 1) تقييم الإشارات المفتوحة بالسعر الحالي
    mem.signals = mem.signals.map((s) => evaluateSignalFromCandles(s, candles));
    await absorbResolvedSignals(mem.signals);
    const effectiveAction = learning.action;
    // 2) تسجيل إشارة جديدة إذا تغيّرت حالة النموذج (مع فترة تهدئة)
    const lastSig = mem.signals[mem.signals.length - 1];
    const lastSigTime = lastSig ? lastSig.time : 0;
    if (
      effectiveAction !== 'WAIT' &&
      effectiveAction !== (mem.lastAction as Verdict) &&
      dec.levels &&
      Date.now() - lastSigTime >= COOLDOWN_MS
    ) {
      const lastCandle = candles[candles.length - 1];
      const sig: MemSignal = {
        id: `${symbol}-${lastCandle.t}`,
        symbol,
        action: effectiveAction,
        time: lastCandle.t,
        entry: dec.levels.entry,
        target: dec.levels.target,
        stop: dec.levels.stop,
        conf: dec.confidence,
        status: 'open',
        reason: learning.blocked ? (learning.reason ?? '') : (dec.reasons.find((r) => !r.startsWith('تقلب')) ?? ''),
        context: { ...currentContext, action: effectiveAction },
      };
      // إزالة إشارة قديمة بنفس الطابع الزمني (تفادي التكرار)
      mem.signals = mem.signals.filter((s) => s.id !== sig.id);
      mem.signals.push(sig);
      if (mem.signals.length > MAX_SIGNALS_PER_COIN) {
        mem.signals = mem.signals.slice(-MAX_SIGNALS_PER_COIN);
      }
    }
    mem.lastAction = effectiveAction;
    data!.coins[symbol] = mem;
    data!.updatedAt = Date.now();
    await persist();
    return { lastAction: mem.lastAction, stats: statsOfCoin(mem), learning };
  }

  static async coinMem(symbol: string): Promise<CoinMemory> {
    await this.ready();
    if (!data!.coins[symbol]) {
      data!.coins[symbol] = { lastAction: 'WAIT', signals: [] };
    }
    return data!.coins[symbol];
  }

  static async statsFor(symbol: string) {
    const mem = await this.coinMem(symbol);
    return statsOfCoin(mem);
  }

  static async recentSignals(symbol: string, count = 12) {
    const mem = await this.coinMem(symbol);
    return [...mem.signals].slice(-count).reverse();
  }

  static async globalStats() {
    await this.ready();
    let wins = 0;
    let losses = 0;
    let neutral = 0;
    let open = 0;
    let total = 0;
    const perCoin: Array<{ symbol: string; stats: ReturnType<typeof statsOfCoin> }> = [];
    for (const coin of COINS) {
      const mem = data!.coins[coin.symbol];
      if (!mem) continue;
      const st = statsOfCoin(mem);
      wins += st.wins;
      losses += st.losses;
      neutral += st.neutral;
      open += st.open;
      total += st.total;
      perCoin.push({ symbol: coin.symbol, stats: st });
    }
    const decided = wins + losses;
    const accuracy = decided > 0 ? wins / decided : null;
    return { wins, losses, neutral, open, total, accuracy, perCoin, updatedAt: data!.updatedAt };
  }

  static async allRecentSignals(count = 20) {
    await this.ready();
    const all: MemSignal[] = [];
    for (const coin of COINS) {
      const mem = data!.coins[coin.symbol];
      if (mem) all.push(...mem.signals.slice(-count));
    }
    return all.sort((a, b) => b.time - a.time).slice(0, count);
  }

  static async reset(symbol?: string) {
    if (symbol) {
      await this.ready();
      await ensureLearningMemory();
      data!.coins[symbol] = { lastAction: 'WAIT', signals: [] };
      learningData.records = learningData.records.filter((r) => r.symbol !== symbol);
      learningData.updatedAt = Date.now();
      data!.updatedAt = Date.now();
      await persist(true);
      await persistLearningMemory();
      return;
    }
    data = null;
    learningData = { version: 1, updatedAt: Date.now(), records: [] };
    learningLoaded = null;
    await fs.rm(FILE, { force: true }).catch(() => {});
    await fs.rm(LEARNING_FILE, { force: true }).catch(() => {});
    await this.ready();
  }
}
