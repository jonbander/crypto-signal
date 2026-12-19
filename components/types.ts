// أنواع البيانات المشتركة بين الواجهة والـ API + دوال تنسيق

export type Verdict = 'BUY' | 'SELL' | 'WAIT';

export interface CoinRow {
  symbol: string;
  name: string;
  nameAr: string;
  decimals: number;
  price: number;
  change24h: number;
  spark: number[];
  action: Verdict;
  score: number;
  confidence: number;
  trust: number;
  accuracy: number | null;
  signals: number;
  weightsUsed?: 'base' | 'learned';
  drop?: { verdict: string; label: string } | null;
}

export interface DropContextView {
  verdict: 'none' | 'opportunity' | 'pullback' | 'warning' | 'collapse';
  label: string;
  score: number;
  reasons: string[];
  features?: { dropAtr: number; dropPct: number; volumeRatio: number; btcDropPct: number | null };
}

export interface DropStatsView {
  oppTotal: number;
  oppOk: number;
  collTotal: number;
  collOk: number;
}

export interface FactorView {
  key: string;
  label: string;
  display: string;
  verdict: Verdict;
  score: number;
  weight: number;
  note: string;
}

export interface SignalView {
  id: string;
  symbol: string;
  action: 'BUY' | 'SELL';
  time: number;
  entry: number;
  target: number;
  stop: number;
  conf: number;
  status: 'open' | 'win' | 'loss' | 'neutral';
  exitTime?: number;
  exitPrice?: number;
  pnlPct?: number;
  mfe?: number;
  mae?: number;
  dropOk?: boolean;
}

export interface AnalyzeData {
  coin: { symbol: string; name: string; nameAr: string; decimals: number };
  price: number;
  change24h: number;
  vol24h: number;
  updatedAt: number;
  monitor: { interval: string; intervalAr: string; candlesSeen: number; lastCandleTime: number };
  chart: { tf: string; tfAr: string; candles: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> };
  decision: {
    action: Verdict;
    score: number;
    confidence: number;
    rawConfidence: number;
    agreement: number;
    weightsUsed?: 'base' | 'learned';
    factors: FactorView[];
    reasons: string[];
    guard: string | null;
    levels: { entry: number; target: number; stop: number; riskReward: number } | null;
  };
  context?: DropContextView | null;
  learning?: {
    adopted: boolean;
    samples: number;
    accBase: number | null;
    accLearned: number | null;
  } | null;
  memory: {
    stats: {
      total: number;
      open: number;
      wins: number;
      losses: number;
      neutral: number;
      accuracy: number | null;
      trust: number;
    };
    drop?: DropStatsView;
    recentSignals: SignalView[];
  };
}

/** بطاقة ارتباط الذاكرة بالنموذج (مرآة MemoryModelMeta في lib/memory.ts) */
export interface MemoryModelView {
  engine: string;
  factors: string;
  threshold: number;
  horizonBars: number;
  horizonInterval: string;
  cooldownMinutes: number;
  maxSignalsPerCoin: number;
  weightsBase: string;
  learning: string;
  dropClassifier: string;
  validatedModel: string;
  validationDoc: string;
  dataSource: string;
}

export interface MemoryData {
  model?: MemoryModelView;
  global: {
    wins: number;
    losses: number;
    neutral: number;
    open: number;
    total: number;
    accuracy: number | null;
    updatedAt: number;
  };
  perCoin: Array<{
    symbol: string;
    nameAr: string;
    decimals: number;
    total: number;
    open: number;
    wins: number;
    losses: number;
    neutral: number;
    accuracy: number | null;
    trust: number;
  }>;
  recent: SignalView[];
}

export interface EngineData {
  global: {
    total: number;
    decided: number;
    wins: number;
    losses: number;
    neutral: number;
    open: number;
    accuracy: number | null;
    profitFactor: number | null;
    expectancy: number | null;
    profitFactorNet: number | null;
    expectancyNet: number | null;
    drop: DropStatsView;
    updatedAt: number;
  };
  learning: {
    minSamples: number;
    maxDrift: number;
    adoptMargin: number;
    coinsAdopted: number;
    coinsConsidered: number;
  };
  curve: number[];
  perCoin: Array<{
    symbol: string;
    nameAr: string;
    total: number;
    decided: number;
    wins: number;
    losses: number;
    accuracy: number | null;
    trust: number;
    profitFactor: number | null;
    expectancy: number | null;
    profitFactorNet: number | null;
    expectancyNet: number | null;
    drop: DropStatsView;
    learning: {
      samples: number;
      adopted: boolean;
      accBase: number | null;
      accLearned: number | null;
      multipliers: Record<string, number> | null;
      reliability: Record<string, number>;
    };
  }>;
}

export function fmtPrice(p: number | null | undefined, decimals = 2): string {
  if (p === null || p === undefined || !isFinite(p)) return '—';
  if (p >= 1000) return p.toLocaleString('en-US', { maximumFractionDigits: 0 });
  return p.toFixed(decimals);
}

export function fmtPct(x: number | null | undefined, digits = 2): string {
  if (x === null || x === undefined || !isFinite(x)) return '—';
  const s = x >= 0 ? '+' : '';
  return `${s}${x.toFixed(digits)}%`;
}

export function fmtTime(t: number | undefined): string {
  if (!t) return '—';
  const d = new Date(t);
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) +
    ' · ' +
    d.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' });
}

export function fmtVol(v: number): string {
  if (!isFinite(v)) return '—';
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(2) + 'K';
  return String(Math.round(v));
}

export const verdictAr = (v: Verdict): string => (v === 'BUY' ? 'شراء' : v === 'SELL' ? 'بيع' : 'انتظار');
export const statusAr = (s: string): string =>
  s === 'win' ? 'صحيحة' : s === 'loss' ? 'خاطئة' : s === 'open' ? 'قيد المتابعة' : 'محايدة';

const COLORS = [
  '#f0b90b', '#7ea6ff', '#0ecb81', '#f6465d', '#a78bfa',
  '#22d3ee', '#fb923c', '#94a3b8',
];
export function coinColor(symbol: string): string {
  let h = 0;
  for (let i = 0; i < symbol.length; i++) h = (h * 31 + symbol.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length];
}
export function coinInitials(symbol: string): string {
  return symbol.replace('USDT', '').slice(0, 3);
}

export function dropClass(v: string): string {
  return v === 'opportunity'
    ? 'opp'
    : v === 'pullback'
      ? 'pb'
      : v === 'warning'
        ? 'warn'
        : v === 'collapse'
          ? 'coll'
          : 'none';
}

export function dropLabelAr(v: string): string {
  return v === 'opportunity'
    ? 'فرصة شراء صحية'
    : v === 'pullback'
      ? 'تصحيح طبيعي'
      : v === 'warning'
        ? 'هبوط مشوش — حذر'
        : v === 'collapse'
          ? 'احتمال انهيار'
          : 'لا يوجد هبوط ملحوظ';
}

// ---- النموذج المدقق (بوابة الزخم · 4 ساعات) ----

export interface StrategyFlipView {
  effT: number; // لحظة سريان الحالة الجديدة (إغلاق شمعة التغيير)
  side: 'LONG' | 'SHORT' | 'FLAT';
  price: number; // إغلاق شمعة التغيير — سعر التنفيذ المرجعي
}

export interface StrategyCoinView {
  symbol: string;
  nameAr: string;
  decimals: number;
  price: number;
  entryRef: number;
  flips: StrategyFlipView[];
  side: 'LONG' | 'SHORT' | 'FLAT';
  sinceT: number | null;
  barsHeld: number;
  newSignal: boolean;
  emaFast: number;
  emaSlow: number;
  gapPct: number;
  atrPct: number;
  atrMedianPct: number;
  volActive: boolean;
  lastBarT: number;
  note: string;
  ready: boolean;
  error?: string | null;
}

export interface StrategyData {
  updatedAt: number;
  source: 'live' | 'stale' | 'none';
  validation: {
    model: string;
    oosWindow: string;
    trades: number;
    profitFactor: number;
    expectancyPct: number;
    winRatePct: number;
    pfAtCost30: number;
    pfAtCost50: number;
    marketBasketPct: number;
    researchWindow: string;
    quartersPositive: string;
    notes: string[];
  };
  coins: StrategyCoinView[];
}
