import { promises as fs } from 'fs';
import path from 'path';
import type { Candle, Indicators } from './indicators';
import { computeAll } from './indicators';
import { decideAt, BUY_TH, type Decision, type Verdict } from './engine';
import type { FactorSnap } from './learning';
import { getKlines } from './binance';
import { COINS } from './coins';

/**
 * الذاكرة المتراكمة للنموذج:
 * - كل إشارة شراء/بيع تُسجَّل لحظة صدورها (دخول / هدف / وقف / ثقة)
 * - مع كل إشارة تُخزَّن «لقطة» درجات المؤشرات الست لحظة القرار (factors)
 *   وسياق الهبوط لحظتها (فرصة أم انهيار) — وهي مادة حلقة التدريب الذاتي
 * - تُقيَّم الإشارة لاحقاً من حركة السعر الفعلية على مدى 8 شموع (ساعتان على إطار 15 دقيقة)
 *   مع قياس أقصى ارتفاع favorable وأقصى هبوط adverse خلال الأفق (MFE/MAE)
 * - تصنيف سياق الهبوط نفسه يُقيَّم: هل «فرصة صحية» ارتدت فعلاً؟ هل «انهيار» استمر؟ (dropOk)
 * - دقة العملة = نسبة الإشارات الصحيحة -> تُحوّل إلى درجة ثقة (trust)
 */

export type SignalStatus = 'open' | 'win' | 'loss' | 'neutral';

/** سياق الهبوط لحظة إصدار الإشارة (لقطة من مصنف فرصة/انهيار) */
export interface SignalCtx {
  verdict: string;
  score: number;
  dropAtr: number;
  dropPct: number;
  volumeRatio: number;
}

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
  factors?: FactorSnap; // لقطة درجات المؤشرات لحظة القرار
  ctx?: SignalCtx; // لقطة سياق الهبوط لحظة القرار
  mfe?: number; // أقصى حركة مؤيدة % خلال الأفق
  mae?: number; // أقصى حركة معاكسة % خلال الأفق
  dropOk?: boolean; // هل صدق تصنيف سياق الهبوط بعد الحسم؟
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

export interface DropStats {
  oppTotal: number;
  oppOk: number;
  collTotal: number;
  collOk: number;
}

const DATA_DIR = path.join(process.cwd(), 'data');
const FILE = path.join(DATA_DIR, 'memory.json');
const MAX_SIGNALS_PER_COIN = 300;
const HORIZON = 8; // شموع متابعة النتيجة (8 × 15 دقيقة = ساعتان)
const MONITOR_INTERVAL = '15m';
const KLINE_LIMIT = 500;
const INTERVAL_MS_15 = 900_000; // 15 دقيقة
const COOLDOWN_MS = 3 * INTERVAL_MS_15; // تهدئة بين الإشارات (45 دقيقة)

let data: MemoryFile | undefined;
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

const r2 = (x: number) => Number(x.toFixed(2));
const r3 = (x: number) => Number(x.toFixed(3));

/** هل صدق تصنيف سياق الهبوط؟ (يُحسب لحظة حسم الإشارة) */
function dropOkOf(sig: MemSignal, favorable: boolean): boolean | undefined {
  const v = sig.ctx?.verdict;
  if (v !== 'opportunity' && v !== 'collapse') return undefined;
  const buys = sig.action === 'BUY';
  const collapse = v === 'collapse';
  // «فرصة» صحيحة: السعر ارتد صعوداً (للشراء) / فشل البيع. «انهيار» صحيح: استمر الهبوط
  return collapse ? (buys ? !favorable : favorable) : buys ? favorable : !favorable;
}

function evaluateSignalFromCandles(sig: MemSignal, candles: Candle[]): MemSignal {
  if (sig.status !== 'open') return sig;
  const horizonEnd = sig.time + HORIZON * INTERVAL_MS_15;
  const dir = sig.action === 'BUY' ? 1 : -1;
  let mfe = 0;
  let mae = 0;
  // ابحث عن الشموع التالية للإشارة ضمن أفق المتابعة
  for (let j = 0; j < candles.length; j++) {
    const cd = candles[j];
    if (cd.t <= sig.time) continue;
    if (cd.t > horizonEnd) break;
    const fav = sig.action === 'BUY' ? ((cd.h - sig.entry) / sig.entry) * 100 : ((sig.entry - cd.l) / sig.entry) * 100;
    const adv = sig.action === 'BUY' ? ((sig.entry - cd.l) / sig.entry) * 100 : ((cd.h - sig.entry) / sig.entry) * 100;
    if (fav > mfe) mfe = fav;
    if (adv > mae) mae = adv;
    if (sig.action === 'BUY') {
      if (cd.h >= sig.target) {
        const pnl = ((sig.target - sig.entry) / sig.entry) * 100 * dir;
        return {
          ...sig,
          status: 'win',
          exitTime: cd.t,
          exitPrice: sig.target,
          pnlPct: r3(pnl),
          mfe: r2(mfe),
          mae: r2(mae),
          dropOk: dropOkOf(sig, true),
        };
      }
      if (cd.l <= sig.stop) {
        const pnl = ((sig.stop - sig.entry) / sig.entry) * 100 * dir;
        return {
          ...sig,
          status: 'loss',
          exitTime: cd.t,
          exitPrice: sig.stop,
          pnlPct: r3(pnl),
          mfe: r2(mfe),
          mae: r2(mae),
          dropOk: dropOkOf(sig, false),
        };
      }
    } else {
      if (cd.l <= sig.target) {
        const pnl = ((sig.target - sig.entry) / sig.entry) * 100 * dir;
        return {
          ...sig,
          status: 'win',
          exitTime: cd.t,
          exitPrice: sig.target,
          pnlPct: r3(pnl),
          mfe: r2(mfe),
          mae: r2(mae),
          dropOk: dropOkOf(sig, true),
        };
      }
      if (cd.h >= sig.stop) {
        const pnl = ((sig.stop - sig.entry) / sig.entry) * 100 * dir;
        return {
          ...sig,
          status: 'loss',
          exitTime: cd.t,
          exitPrice: sig.stop,
          pnlPct: r3(pnl),
          mfe: r2(mfe),
          mae: r2(mae),
          dropOk: dropOkOf(sig, false),
        };
      }
    }
  }
  // انتهى أفق المتابعة دون لمس الهدف أو الوقف -> خروج عند آخر شمعة في الأفق
  let exitCandle: Candle | null = null;
  for (const cd of candles) {
    if (cd.t > sig.time && cd.t <= horizonEnd) exitCandle = cd;
  }
  if (exitCandle) {
    const pnl = ((exitCandle.c - sig.entry) / sig.entry) * 100 * dir;
    const status: SignalStatus = pnl >= 0.4 ? 'win' : pnl <= -0.4 ? 'loss' : 'neutral';
    return {
      ...sig,
      status,
      exitTime: exitCandle.t,
      exitPrice: exitCandle.c,
      pnlPct: r3(pnl),
      mfe: r2(mfe),
      mae: r2(mae),
      dropOk: dropOkOf(sig, mfe >= mae),
    };
  }
  // أفق المتابعة لم يكتمل بعد -> تبقى مفتوحة
  return sig;
}

interface CoinStats {
  total: number;
  open: number;
  wins: number;
  losses: number;
  neutral: number;
  decided: number;
  accuracy: number | null;
  trust: number;
  profitFactor: number | null;
  expectancy: number | null;
  drop: DropStats;
}

function statsOfCoin(mem: CoinMemory): CoinStats {
  const total = mem.signals.length;
  const open = mem.signals.filter((s) => s.status === 'open').length;
  const wins = mem.signals.filter((s) => s.status === 'win').length;
  const losses = mem.signals.filter((s) => s.status === 'loss').length;
  const neutral = mem.signals.filter((s) => s.status === 'neutral').length;
  const decided = wins + losses;
  const accuracy = decided > 0 ? wins / decided : null;
  const trust = decided >= 5 && accuracy !== null ? Math.min(1.4, Math.max(0.6, 0.6 + accuracy * 0.8)) : 1.0;
  const withPnl = mem.signals.filter((s) => s.status !== 'open' && s.pnlPct !== undefined);
  const sumWin = withPnl.filter((s) => s.status === 'win').reduce((a, s) => a + (s.pnlPct ?? 0), 0);
  const sumLoss = withPnl.filter((s) => s.status === 'loss').reduce((a, s) => a + Math.abs(s.pnlPct ?? 0), 0);
  const profitFactor = sumLoss > 0 ? r2(sumWin / sumLoss) : null;
  const expectancy = withPnl.length > 0 ? r3(withPnl.reduce((a, s) => a + (s.pnlPct ?? 0), 0) / withPnl.length) : null;
  const opp = mem.signals.filter((s) => s.ctx?.verdict === 'opportunity' && s.dropOk !== undefined && s.status !== 'open');
  const coll = mem.signals.filter((s) => s.ctx?.verdict === 'collapse' && s.dropOk !== undefined && s.status !== 'open');
  const drop: DropStats = {
    oppTotal: opp.length,
    oppOk: opp.filter((s) => s.dropOk === true).length,
    collTotal: coll.length,
    collOk: coll.filter((s) => s.dropOk === true).length,
  };
  return { total, open, wins, losses, neutral, decided, accuracy, trust, profitFactor, expectancy, drop };
}

/** لقطة درجات المؤشرات لحظة القرار (مادة التدريب الذاتي) */
function factorsSnap(dec: Decision): FactorSnap {
  const sc = (k: string) => dec.factors.find((f) => f.key === k)?.score ?? 0;
  return { rsi: r2(sc('rsi')), macd: r2(sc('macd')), ema: r2(sc('ema')), trend: r2(sc('trend')), bb: r2(sc('bb')), roc: r2(sc('roc')) };
}

/** لقطة سياق الهبوط لحظة القرار */
function ctxSnap(dec: Decision): SignalCtx | undefined {
  if (!dec.ctx || dec.ctx.verdict === 'none') return undefined;
  return {
    verdict: dec.ctx.verdict,
    score: r2(dec.ctx.score),
    dropAtr: r2(dec.ctx.features.dropAtr),
    dropPct: r2(dec.ctx.features.dropPct),
    volumeRatio: r2(dec.ctx.features.volumeRatio),
  };
}

/** تغير بيتكوين % عند وقت معين (عدوى السوق لمصنف الهبوط) */
function btcDropAt(map: Map<number, number> | undefined, t: number): number | undefined {
  if (!map) return undefined;
  const now = map.get(t);
  const prev = map.get(t - 6 * INTERVAL_MS_15);
  if (now === undefined || prev === undefined || prev === 0) return undefined;
  return ((now - prev) / prev) * 100;
}

export class MemoryStore {
  /** تحميل الذاكرة، وإنشاءها أول مرة عبر مسح تاريخ 500 شمعة لكل عملة */
  static async ready(): Promise<MemoryFile> {
    if (!data) {
      if (!bootstrapping) {
        bootstrapping = (async () => {
          await fs.mkdir(DATA_DIR, { recursive: true });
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
        })();
      }
      await bootstrapping;
      bootstrapping = null;
    }
    const d: MemoryFile | undefined = data;
    if (!d) throw new Error('فشل تهيئة الذاكرة المتراكمة');
    return d;
  }

  /** إعادة بناء الذاكرة من التاريخ (تشغيل أولي أو تصفير) */
  static async backfillAll() {
    if (!data) data = { version: 1, updatedAt: Date.now(), coins: {} };
    // شموع بيتكوين كمرجع لعدوى السوق في مصنف الهبوط
    let btcMap: Map<number, number> | undefined;
    try {
      const btc = await getKlines('BTCUSDT', MONITOR_INTERVAL, KLINE_LIMIT);
      btcMap = new Map(btc.candles.map((c) => [c.t, c.c]));
    } catch {
      btcMap = undefined;
    }
    for (const coin of COINS) {
      try {
        const { candles } = await getKlines(coin.symbol, MONITOR_INTERVAL, KLINE_LIMIT);
        this.backfillCoin(coin.symbol, candles, coin.symbol === 'BTCUSDT' ? undefined : btcMap);
      } catch {
        // تجاهل العملة عند فشل الجلب
      }
    }
    data.updatedAt = Date.now();
  }

  private static backfillCoin(symbol: string, candles: Candle[], btcMap?: Map<number, number>) {
    const mem: CoinMemory = { lastAction: 'WAIT', signals: [] };
    const ind = computeAll(candles);
    let lastAction: Verdict = 'WAIT';
    let lastSigTime = 0;
    for (let i = 80; i < candles.length; i++) {
      const btcDropPct = btcDropAt(btcMap, candles[i].t);
      const dec = decideAt(ind, i, BUY_TH, { btcDropPct });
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
          factors: factorsSnap(dec),
          ctx: ctxSnap(dec),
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
    dec: Decision
  ): Promise<{ lastAction: string; stats: CoinStats }> {
    const mem = await this.coinMem(symbol);
    // 1) تقييم الإشارات المفتوحة بالسعر الحالي
    mem.signals = mem.signals.map((s) => evaluateSignalFromCandles(s, candles));
    // 2) تسجيل إشارة جديدة إذا تغيّرت حالة النموذج (مع فترة تهدئة)
    const lastSig = mem.signals[mem.signals.length - 1];
    const lastSigTime = lastSig ? lastSig.time : 0;
    if (
      dec.action !== 'WAIT' &&
      dec.action !== (mem.lastAction as Verdict) &&
      dec.levels &&
      Date.now() - lastSigTime >= COOLDOWN_MS
    ) {
      const lastCandle = candles[candles.length - 1];
      const sig: MemSignal = {
        id: `${symbol}-${lastCandle.t}`,
        symbol,
        action: dec.action,
        time: lastCandle.t,
        entry: dec.levels.entry,
        target: dec.levels.target,
        stop: dec.levels.stop,
        conf: dec.confidence,
        status: 'open',
        reason: dec.reasons.find((r) => !r.startsWith('تقلب')) ?? '',
        factors: factorsSnap(dec),
        ctx: ctxSnap(dec),
      };
      // إزالة إشارة قديمة بنفس الطابع الزمني (تفادي التكرار)
      mem.signals = mem.signals.filter((s) => s.id !== sig.id);
      mem.signals.push(sig);
      if (mem.signals.length > MAX_SIGNALS_PER_COIN) {
        mem.signals = mem.signals.slice(-MAX_SIGNALS_PER_COIN);
      }
    }
    mem.lastAction = dec.action;
    data!.coins[symbol] = mem;
    data!.updatedAt = Date.now();
    await persist();
    return { lastAction: mem.lastAction, stats: statsOfCoin(mem) };
  }

  /** حفظ فوري مخصص للمهام القصيرة التي تنتهي بعد تحديث عدة عملات. */
  static async flush(): Promise<void> {
    await this.ready();
    await persist(true);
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

  /** كل إشارات العملة (لحلقة التدريب الذاتي) */
  static async rawSignals(symbol: string): Promise<MemSignal[]> {
    const mem = await this.coinMem(symbol);
    return [...mem.signals];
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
    let sumWin = 0;
    let sumLoss = 0;
    let pnlSum = 0;
    let pnlN = 0;
    const drop: DropStats = { oppTotal: 0, oppOk: 0, collTotal: 0, collOk: 0 };
    const perCoin: Array<{ symbol: string; stats: CoinStats }> = [];
    for (const coin of COINS) {
      const mem = data!.coins[coin.symbol];
      if (!mem) continue;
      const st = statsOfCoin(mem);
      wins += st.wins;
      losses += st.losses;
      neutral += st.neutral;
      open += st.open;
      total += st.total;
      for (const s of mem.signals) {
        if (s.status === 'open' || s.pnlPct === undefined) continue;
        pnlSum += s.pnlPct;
        pnlN++;
        if (s.status === 'win') sumWin += s.pnlPct;
        if (s.status === 'loss') sumLoss += Math.abs(s.pnlPct);
      }
      drop.oppTotal += st.drop.oppTotal;
      drop.oppOk += st.drop.oppOk;
      drop.collTotal += st.drop.collTotal;
      drop.collOk += st.drop.collOk;
      perCoin.push({ symbol: coin.symbol, stats: st });
    }
    const decided = wins + losses;
    const accuracy = decided > 0 ? wins / decided : null;
    const profitFactor = sumLoss > 0 ? r2(sumWin / sumLoss) : null;
    const expectancy = pnlN > 0 ? r3(pnlSum / pnlN) : null;
    return { wins, losses, neutral, open, total, decided, accuracy, profitFactor, expectancy, drop, perCoin, updatedAt: data!.updatedAt };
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

  static async reset() {
    data = undefined;
    await fs.rm(FILE, { force: true }).catch(() => {});
    await this.ready();
  }
}
