export interface CoinDef {
  symbol: string;
  name: string;
  nameAr: string;
  decimals: number;
}

export const COINS: CoinDef[] = [
  { symbol: 'BTCUSDT', name: 'Bitcoin', nameAr: 'بيتكوين', decimals: 2 },
  { symbol: 'ETHUSDT', name: 'Ethereum', nameAr: 'إيثريوم', decimals: 2 },
  { symbol: 'BNBUSDT', name: 'BNB', nameAr: 'بينانس كوين', decimals: 2 },
  { symbol: 'SOLUSDT', name: 'Solana', nameAr: 'سولانا', decimals: 2 },
  { symbol: 'XRPUSDT', name: 'XRP', nameAr: 'ريبل', decimals: 4 },
  { symbol: 'ADAUSDT', name: 'Cardano', nameAr: 'كاردانو', decimals: 4 },
  { symbol: 'DOGEUSDT', name: 'Dogecoin', nameAr: 'دوجكوين', decimals: 5 },
  { symbol: 'TRXUSDT', name: 'TRON', nameAr: 'ترون', decimals: 4 },
];

export const COIN_MAP = new Map(COINS.map((c) => [c.symbol, c]));

export function coinNameAr(symbol: string): string {
  return COIN_MAP.get(symbol)?.nameAr ?? symbol;
}

export function coinDecimals(symbol: string): number {
  return COIN_MAP.get(symbol)?.decimals ?? 2;
}
