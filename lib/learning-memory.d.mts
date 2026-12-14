export type Verdict = 'BUY' | 'SELL' | 'WAIT';
export interface LearningContext { score: number; agreement: number; atrRatio: number; trend: 'up' | 'down' | 'unknown'; momentum: 'positive' | 'negative' | 'unknown'; action: Verdict; }
export interface LearningRecord { signalId: string; symbol: string; action: Verdict; status: 'loss' | 'win' | 'neutral'; pnlPct: number | null; lossReason: string | null; context: LearningContext; outcomeAt: number; }
export interface LearningMemory { version: 1; updatedAt: number; records: LearningRecord[]; }
export function normalizeContext(context?: Partial<LearningContext>): LearningContext;
export function contextSimilarity(a: Partial<LearningContext>, b: Partial<LearningContext>): number;
export function recordOutcome(memory: unknown, signal: {id: string; symbol?: string; action: Verdict; status: 'loss'|'win'|'neutral'; pnlPct?: number; exitTime?: number; reason?: string; context?: Partial<LearningContext>}): LearningMemory;
export function applyLossMemory(memory: unknown, candidate: {symbol: string; action: Verdict; context: Partial<LearningContext>}, options?: {minEvidence?: number; similarityThreshold?: number; adverseRateThreshold?: number}): {action: Verdict; blocked: boolean; evidenceCount: number; similarLosses: number; adverseRate: number; reason: string|null; matchedReasons: string[]};
export function sanitizeMemory(memory: unknown): LearningMemory;
