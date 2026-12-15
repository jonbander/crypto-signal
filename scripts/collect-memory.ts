import { COINS } from '../lib/coins';
import { getKlines } from '../lib/binance';
import { computeAll } from '../lib/indicators';
import { decideAt, BUY_TH } from '../lib/engine';
import { learningProfileFor } from '../lib/learning';
import { MemoryStore } from '../lib/memory';

async function main() {
  const started = Date.now();
  await MemoryStore.ready();

  const btc = await getKlines('BTCUSDT', '15m', 500);
  if (btc.source !== 'live') {
    throw new Error('LIVE_DATA_REQUIRED: BTCUSDT data source was sim; memory was not updated');
  }
  const btcN = btc.candles.length;
  const btcDropPct =
    btcN > 6 && btc.candles[btcN - 7].c > 0
      ? ((btc.candles[btcN - 1].c - btc.candles[btcN - 7].c) / btc.candles[btcN - 7].c) * 100
      : undefined;

  const actions: Record<string, number> = {};
  for (const coin of COINS) {
    const market = coin.symbol === 'BTCUSDT' ? btc : await getKlines(coin.symbol, '15m', 500);
    if (market.source !== 'live') {
      throw new Error(`LIVE_DATA_REQUIRED: ${coin.symbol} data source was ${market.source}; memory was not updated`);
    }
    const { candles } = market;
    if (candles.length < 80) throw new Error(`${coin.symbol}: insufficient candles (${candles.length})`);
    const indicators = computeAll(candles);
    const signals = await MemoryStore.rawSignals(coin.symbol);
    const profile = learningProfileFor(coin.symbol, signals, true);
    const decision = decideAt(indicators, candles.length - 1, BUY_TH, {
      mult: profile.adopted ? profile.multipliers : null,
      btcDropPct: coin.symbol === 'BTCUSDT' ? undefined : btcDropPct,
    });
    await MemoryStore.updateCoin(coin.symbol, candles, indicators, decision);
    actions[decision.action] = (actions[decision.action] ?? 0) + 1;
  }

  await MemoryStore.flush();
  const stats = await MemoryStore.globalStats();
  console.log(JSON.stringify({
    ok: true,
    at: new Date().toISOString(),
    durationMs: Date.now() - started,
    source: btc.source,
    actions,
    total: stats.total,
    wins: stats.wins,
    losses: stats.losses,
    neutral: stats.neutral,
    open: stats.open,
  }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
