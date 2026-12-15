'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import CoinDetail from '@/components/CoinDetail';
import MemoryView from '@/components/MemoryView';
import EngineView from '@/components/EngineView';
import HowItWorks from '@/components/HowItWorks';
import ValidatedView from '@/components/ValidatedView';
import PaperTradingView from '@/components/PaperTradingView';
import { IconMarket, IconBrain, IconGauge, IconHelp, IconTrend, IconBuy, IconSell, IconWait, IconJournal } from '@/components/icons';
import { type CoinRow, coinColor, coinInitials, dropClass, fmtPct, fmtPrice } from '@/components/types';
import { MiniSpark } from '@/components/CoinDetail';

type Tab = 'market' | 'model' | 'paper' | 'memory' | 'engine' | 'how';

function CoinCard({ coin, onOpen }: { coin: CoinRow; onOpen: (s: string) => void }) {
  const chgCls = coin.change24h > 0.05 ? 'up' : coin.change24h < -0.05 ? 'down' : 'flat';
  const v = coin.action;
  const cls = v === 'BUY' ? 'buy' : v === 'SELL' ? 'sell' : 'wait';
  return (
    <div className="coin-card" onClick={() => onOpen(coin.symbol)}>
      <div className="coin-icon" style={{ background: `${coinColor(coin.symbol)}1f`, color: coinColor(coin.symbol) }}>
        {coinInitials(coin.symbol)}
      </div>
      <div className="coin-info">
        <div className="coin-name">{coin.nameAr}</div>
        <div className="coin-symbol num">
          {coin.symbol.replace('USDT', '')}/USDT
          {coin.accuracy !== null && (
            <span style={{ color: 'var(--muted2)' }}> · دقة {coin.accuracy}%</span>
          )}
        </div>
      </div>
      <div className="coin-info" style={{ textAlign: 'end', flex: '0 0 auto' }}>
        <div className="coin-price num">${fmtPrice(coin.price, coin.decimals)}</div>
        <div className={`coin-chg num ${chgCls}`}>{fmtPct(coin.change24h)}</div>
      </div>
      <MiniSpark data={coin.spark} color={coinColor(coin.symbol)} />
      <div className="sig-chip">
        <span className={`badge ${cls}`}
        >
          {v === 'BUY' ? <IconBuy size={13} /> : v === 'SELL' ? <IconSell size={13} /> : <IconWait size={13} />}
          {v === 'BUY' ? 'شراء' : v === 'SELL' ? 'بيع' : 'انتظار'}
        </span>
        <span className="sig-conf num">ثقة {coin.confidence}%</span>
        {coin.drop && (coin.drop.verdict === 'opportunity' || coin.drop.verdict === 'collapse') && (
          <span className={`drop-mini ${dropClass(coin.drop.verdict)}`}
          >
            {coin.drop.verdict === 'opportunity' ? 'هبوط فرصة' : 'حذر: انهيار'}
          </span>
        )}
      </div>
    </div>
  );
}

export default function Home() {
  const [tab, setTab] = useState<Tab>('market');
  const [coins, setCoins] = useState<CoinRow[] | null>(null);
  const [source, setSource] = useState<'live' | 'sim'>('live');
  const [selected, setSelected] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const loadMarket = useCallback(async () => {
    try {
      const res = await fetch('/api/market', { cache: 'no-store' });
      const json = await res.json();
      if (!mounted.current) return;
      if (json && Array.isArray(json.coins)) {
        setCoins(json.coins);
        setSource(json.source);
        setUpdatedAt(json.updatedAt);
        setError(null);
      } else {
        setError(json?.error ?? 'تعذر جلب بيانات السوق');
      }
    } catch {
      if (mounted.current) setError('تعذر الاتصال بالخدمة — سيعاد المحاولة تلقائياً');
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void loadMarket();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void loadMarket();
    }, 15_000);
    const vis = () => {
      if (document.visibilityState === 'visible') void loadMarket();
    };
    document.addEventListener('visibilitychange', vis);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', vis);
    };
  }, [loadMarket]);

  const openCoin = (s: string) => setSelected(s);

  return (
    <div className="app">
      <div className="screen">
        <div className="topbar">
          <div className="brand">
            <div className="logo">ص</div>
            <div>
              <h1>سيجنال</h1>
              <div className="sub">توصيات تداول العملات الرقمية · نموذج بذاكرة متراكمة</div>
            </div>
          </div>
          <div className={`live-dot ${source === 'sim' ? 'sim' : ''}`}>
            <span className="dot" />
            {source === 'sim' ? 'محاكاة' : 'بيانات حية'}
          </div>
        </div>

        {tab === 'market' && (
          <>
            {error && <div className="empty">{error}</div>}
            {!coins && !error && (
              <>
                <div className="skeleton sk-card" />
                <div className="skeleton sk-card" />
                <div className="skeleton sk-card" />
                <div className="skeleton sk-card" />
              </>
            )}
            {coins && coins.length === 0 && <div className="empty">لا توجد عملات للعرض</div>}
            {coins &&
              coins.map((c) => <CoinCard key={c.symbol} coin={c} onOpen={openCoin} />)}
            {coins && (
              <div className="update-line">
                تحديث تلقائي كل 15 ثانية · آخر تحديث{' '}
                {updatedAt ? new Date(updatedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'}
              </div>
            )}
          </>
        )}

        {tab === 'model' && <ValidatedView />}
        {tab === 'paper' && <PaperTradingView />}
        {tab === 'memory' && <MemoryView onOpenCoin={openCoin} />}
        {tab === 'engine' && <EngineView />}
        {tab === 'how' && <HowItWorks />}
      </div>

      {selected && <CoinDetail symbol={selected} onClose={() => setSelected(null)} />}

      <nav className="tabbar">
        <button className={`tab ${tab === 'market' ? 'active' : ''}`} onClick={() => setTab('market')}>
          <IconMarket />
          السوق
        </button>
        <button className={`tab ${tab === 'model' ? 'active' : ''}`} onClick={() => setTab('model')}>
          <IconTrend />
          النموذج
        </button>
        <button className={`tab ${tab === 'paper' ? 'active' : ''}`} onClick={() => setTab('paper')}>
          <IconJournal />
          الورقي
        </button>
        <button className={`tab ${tab === 'memory' ? 'active' : ''}`} onClick={() => setTab('memory')}>
          <IconBrain />
          الذاكرة
        </button>
        <button className={`tab ${tab === 'engine' ? 'active' : ''}`} onClick={() => setTab('engine')}>
          <IconGauge />
          الأداء
        </button>
        <button className={`tab ${tab === 'how' ? 'active' : ''}`} onClick={() => setTab('how')}>
          <IconHelp />
          كيف يعمل
        </button>
      </nav>
    </div>
  );
}
