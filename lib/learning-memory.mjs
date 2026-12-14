/**
 * Experimental contextual loss memory for crypto-signal.
 * Stores compact, explainable loss patterns and applies a conservative abstention gate.
 * No model weights are changed: the "learning" is retrieval + evidence-weighted policy adaptation.
 */
export const MEMORY_VERSION = 1;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const finite = (x) => Number.isFinite(x);

export function normalizeContext(context = {}) {
  return {
    score: finite(context.score) ? clamp(context.score, -1, 1) : 0,
    agreement: finite(context.agreement) ? clamp(context.agreement, 0, 1) : 0,
    atrRatio: finite(context.atrRatio) ? clamp(context.atrRatio, 0, 8) : 1,
    trend: context.trend === 'up' || context.trend === 'down' ? context.trend : 'unknown',
    momentum: context.momentum === 'positive' || context.momentum === 'negative' ? context.momentum : 'unknown',
    action: context.action === 'BUY' || context.action === 'SELL' ? context.action : 'WAIT',
  };
}

export function contextSimilarity(a, b) {
  const x = normalizeContext(a), y = normalizeContext(b);
  const scoreSim = 1 - Math.abs(x.score - y.score) / 2;
  const agreementSim = 1 - Math.abs(x.agreement - y.agreement);
  const atrSim = 1 - Math.min(1, Math.abs(Math.log((x.atrRatio + 0.05) / (y.atrRatio + 0.05))) / 2.5);
  const trendSim = x.trend === y.trend ? 1 : (x.trend === 'unknown' || y.trend === 'unknown' ? 0.5 : 0);
  const momentumSim = x.momentum === y.momentum ? 1 : (x.momentum === 'unknown' || y.momentum === 'unknown' ? 0.5 : 0);
  const actionSim = x.action === y.action ? 1 : 0;
  return clamp(0.24 * scoreSim + 0.18 * agreementSim + 0.20 * atrSim + 0.14 * trendSim + 0.14 * momentumSim + 0.10 * actionSim, 0, 1);
}

/** A loss becomes a memory only after its outcome is finalized; duplicate ids are ignored. */
export function recordOutcome(memory, signal) {
  const base = sanitizeMemory(memory);
  if (!signal || !signal.id || (signal.status !== 'loss' && signal.status !== 'win' && signal.status !== 'neutral')) {
    return base;
  }
  if (base.records.some((r) => r.signalId === signal.id)) return base;
  const pnlPct = finite(signal.pnlPct) ? signal.pnlPct : null;
  const record = {
    signalId: String(signal.id),
    symbol: String(signal.symbol ?? 'UNKNOWN'),
    action: signal.action === 'BUY' || signal.action === 'SELL' ? signal.action : 'WAIT',
    status: signal.status,
    pnlPct,
    lossReason: signal.status === 'loss' ? classifyLoss(signal) : null,
    context: normalizeContext(signal.context),
    outcomeAt: finite(signal.exitTime) ? signal.exitTime : Date.now(),
  };
  base.records.push(record);
  if (base.records.length > 2000) base.records = base.records.slice(-2000);
  base.updatedAt = Date.now();
  return base;
}

export function classifyLoss(signal) {
  const pnl = finite(signal.pnlPct) ? signal.pnlPct : null;
  const context = normalizeContext(signal.context);
  const reasonText = String(signal.reason ?? '').toLowerCase();
  if (reasonText.includes('stop') || reasonText.includes('وقف')) return 'stop_hit';
  if (context.atrRatio >= 2.2) return 'high_volatility';
  if (context.trend !== 'unknown' && ((signal.action === 'BUY' && context.trend === 'down') || (signal.action === 'SELL' && context.trend === 'up'))) return 'counter_trend';
  if (pnl !== null && pnl <= -1.5) return 'large_adverse_move';
  if (reasonText.includes('horizon') || reasonText.includes('expiry') || reasonText.includes('انتهاء')) return 'horizon_expiry_loss';
  return 'unclassified_loss';
}

/**
 * Conservative learned gate: only block if enough similar losses exist and their
 * weighted adverse rate is high. Wins/neutral outcomes in the neighborhood reduce
 * the penalty. The returned decision is auditable and never changes WAIT into a trade.
 */
export function applyLossMemory(memory, candidate, options = {}) {
  const minEvidence = options.minEvidence ?? 3;
  const similarityThreshold = options.similarityThreshold ?? 0.72;
  const adverseRateThreshold = options.adverseRateThreshold ?? 0.70;
  const base = sanitizeMemory(memory);
  const context = normalizeContext(candidate.context);
  const neighbors = base.records.filter((r) => r.symbol === candidate.symbol && r.action === candidate.action)
    .map((r) => ({ record: r, similarity: contextSimilarity(context, r.context) }))
    .filter((x) => x.similarity >= similarityThreshold);
  const weightedLoss = neighbors.reduce((s, x) => s + (x.record.status === 'loss' ? x.similarity : 0), 0);
  const weightedTotal = neighbors.reduce((s, x) => s + x.similarity, 0);
  const adverseRate = weightedTotal > 0 ? weightedLoss / weightedTotal : 0;
  const blocked = candidate.action !== 'WAIT' && neighbors.filter((x) => x.record.status === 'loss').length >= minEvidence && adverseRate >= adverseRateThreshold;
  return {
    action: blocked ? 'WAIT' : candidate.action,
    blocked,
    evidenceCount: neighbors.length,
    similarLosses: neighbors.filter((x) => x.record.status === 'loss').length,
    adverseRate: Number(adverseRate.toFixed(4)),
    reason: blocked ? 'امتناع: ذاكرة الخسائر وجدت نمطاً مشابهاً ذا معدل خسارة مرتفع' : null,
    matchedReasons: [...new Set(neighbors.filter((x) => x.record.status === 'loss').map((x) => x.record.lossReason).filter(Boolean))],
  };
}

export function sanitizeMemory(memory) {
  const records = Array.isArray(memory?.records) ? memory.records.filter((r) =>
    r && typeof r.signalId === 'string' && ['loss', 'win', 'neutral'].includes(r.status) &&
    (r.action === 'BUY' || r.action === 'SELL' || r.action === 'WAIT')
  ).map((r) => ({
    signalId: r.signalId, symbol: String(r.symbol ?? 'UNKNOWN'), action: r.action,
    status: r.status, pnlPct: finite(r.pnlPct) ? r.pnlPct : null,
    lossReason: typeof r.lossReason === 'string' ? r.lossReason : null,
    context: normalizeContext(r.context), outcomeAt: finite(r.outcomeAt) ? r.outcomeAt : 0,
  })) : [];
  return { version: MEMORY_VERSION, updatedAt: finite(memory?.updatedAt) ? memory.updatedAt : 0, records };
}
