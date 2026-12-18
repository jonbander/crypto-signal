'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createPaper,
  loadPaper,
  savePaper,
  reconcilePaper,
  computeStats,
  perCoinStats,
  equityPoints,
  unrealizedPct,
  unrealizedUsd,
  parseImportedPaper,
  PAPER_START_BALANCE,
  PAPER_TARGET_WINRATE,
  PAPER_GATE_WEEKS,
  PAPER_FEES_PCT,
  PAPER_ALLOC_PCT,
  PAPER_MIN_SAMPLES,
  PAPER_STORAGE_KEY,
  type PaperState,
  type PaperPosition,
  type PaperTrade,
  type PaperSyncEvent,
} from '@/lib/paper';
import { type StrategyData, type StrategyCoinView, fmtPrice, fmtTime } from './types';
import { IconBuy, IconSell, IconRefresh } from './icons';

// مفتاح تجاهل حساب السيرفر التلقائي — يحفظ startAt للحساب المتجاهَل
const SERVER_IGNORE_KEY = 'signal-paper-server-ignored';

// ---------- عناصر مساعدة ----------

function Progress({ pct, color }: { pct: number; color: string }) {
  return (
    <div className="prog">
      <div
        className="prog-fill"
        style={{ width: `${Math.min(100, Math.max(0, pct))}%`, background: color }}
      />
    </div>
  );
}

function EquitySpark({ points }: { points: Array<{ t: number; v: number }> }) {
  if (points.length < 2) {
    return (
      <div className="empty" style={{ padding: 18 }}>
        يظهر منحنى الرصيد بعد أول صفقة مغلقة
      </div>
    );
  }
  const w = 320;
  const h = 64;
  const vals = points.map((p) => p.v);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  const step = w / (points.length - 1);
  const pts = points
    .map((p, i) => `${(i * step).toFixed(1)},${(h - 4 - ((p.v - min) / span) * (h - 8)).toFixed(1)}`)
    .join(' ');
  const up = points[points.length - 1].v >= points[0].v;
  return (
    <div dir="ltr" style={{ padding: '8px 4px 2px' }}>
      <svg viewBox={`0 0 ${w} ${h}`} width="100%" height={h} preserveAspectRatio="none">
        <polyline
          points={pts}
          fill="none"
          stroke={up ? 'var(--green)' : 'var(--red)'}
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      </svg>
      <div className="num" style={{ fontSize: 10, color: 'var(--muted2)', textAlign: 'right' }}>
        ${min.toFixed(0)} — ${max.toFixed(0)}
      </div>
    </div>
  );
}

function sideAr(side: 'LONG' | 'SHORT'): string {
  return side === 'LONG' ? 'شراء' : 'بيع';
}

function PositionRow({ p, coin }: { p: PaperPosition; coin?: StrategyCoinView }) {
  const price = coin && coin.ready && coin.price > 0 ? coin.price : p.entryPrice;
  const dec = coin?.decimals ?? 2;
  const u = unrealizedPct(p.side, p.entryPrice, price);
  const uUsd = unrealizedUsd(p, price);
  const uCls = u > 0.001 ? 'up' : u < -0.001 ? 'down' : 'flat';
  return (
    <div className="mem-coin">
      <div className="row1">
        <span className="n">
          {coin?.nameAr ?? p.symbol.replace('USDT', '')}{' '}
          <span className="num" style={{ color: 'var(--muted2)', fontSize: 11 }}>
            {p.symbol.replace('USDT', '')}
          </span>
        </span>
        <span className={`badge ${p.side === 'LONG' ? 'buy' : 'sell'}`}>
          {p.side === 'LONG' ? <IconBuy size={13} /> : <IconSell size={13} />}
          {sideAr(p.side)}
        </span>
      </div>
      <div className="acc-row">
        <span className="num">
          دخول ${fmtPrice(p.entryPrice, dec)} → الآن ${fmtPrice(price, dec)}
        </span>
        <span className={`num ${uCls}`} style={{ fontWeight: 700 }}>
          {u >= 0 ? '+' : ''}
          {u.toFixed(2)}% · {uUsd >= 0 ? '+' : ''}
          {uUsd.toFixed(2)}$
        </span>
      </div>
      <div className="acc-row" style={{ marginTop: 4 }}>
        <span>
          مخصص <span className="num">{p.alloc.toFixed(2)}$</span> · منذ{' '}
          <span className="num">{fmtTime(p.entryT)}</span>
        </span>
        <span>خروج عند انعكاس حالة النموذج</span>
      </div>
    </div>
  );
}

function TradeRow({ t, name }: { t: PaperTrade; name: string }) {
  const netCls = t.netPct > 0 ? 'up' : t.netPct < 0 ? 'down' : 'flat';
  return (
    <div className="trade-row">
      <span className={`t-res ${t.win ? 'win' : 'loss'}`}>{t.win ? 'ربح' : 'خسارة'}</span>
      <span className="t-name">{name}</span>
      <span className={`badge ${t.side === 'LONG' ? 'buy' : 'sell'}`}>{sideAr(t.side)}</span>
      <span className={`num t-net ${netCls}`}>
        {t.netPct >= 0 ? '+' : ''}
        {t.netPct.toFixed(2)}%
      </span>
      <span className={`num t-pnl ${t.pnlUsd >= 0 ? 'up' : 'down'}`}>
        {t.pnlUsd >= 0 ? '+' : ''}
        {t.pnlUsd.toFixed(2)}$
      </span>
      <span className="num t-when">{fmtTime(t.exitT)}</span>
    </div>
  );
}

// ---------- الواجهة الرئيسية ----------

export default function PaperTradingView() {
  const [paper, setPaper] = useState<PaperState | null>(null);
  const [data, setData] = useState<StrategyData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [events, setEvents] = useState<PaperSyncEvent[]>([]);
  const [confirmReset, setConfirmReset] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const paperRef = useRef<PaperState | null>(null);
  const aliveRef = useRef(true);
  const [server, setServer] = useState<{ state: PaperState; fetchedAt: number } | null>(null);
  const serverIgnoredRef = useRef<string | null>(null);

  const sync = useCallback(async (p: PaperState) => {
    try {
      const res = await fetch('/api/strategy', { cache: 'no-store' });
      const json = (await res.json()) as StrategyData & { error?: string };
      if (!aliveRef.current) return;
      if (!json || !json.coins) {
        setError(json?.error ?? 'تعذر جلب حالة النموذج');
        return;
      }
      setData(json);
      setError(null);
      const { state, events: ev } = reconcilePaper(p, json.coins);
      const baselineCompleted =
        Object.keys(state.lastFlipT).length !== Object.keys(p.lastFlipT).length;
      if (ev.length > 0) {
        savePaper(state);
        setPaper(state);
        paperRef.current = state;
        setEvents(ev);
        setNote(`سُجّلت ${ev.length} حركة من إشارات النموذج`);
      } else if (baselineCompleted) {
        savePaper(state);
        setPaper(state);
        paperRef.current = state;
      }
    } catch {
      if (aliveRef.current) setError('تعذر الاتصال — سيعاد المحاولة تلقائياً');
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    const loaded = loadPaper();
    setPaper(loaded);
    paperRef.current = loaded;
    if (loaded) void sync(loaded);
    try {
      serverIgnoredRef.current = window.localStorage.getItem(SERVER_IGNORE_KEY);
    } catch {
      serverIgnoredRef.current = null;
    }
    // حالة السيرفر التلقائي — العامل على GitHub Actions يجمع البيانات حتى مع إغلاق التطبيق
    void (async () => {
      try {
        const r = await fetch('/api/paper', { cache: 'no-store' });
        const j = (await r.json()) as { state: PaperState | null; fetchedAt?: number };
        if (aliveRef.current && j && j.state) {
          setServer({ state: j.state, fetchedAt: j.fetchedAt ?? Date.now() });
        }
      } catch {
        // السيرفر اختياري — تعمل الواجهة بحساب الجهاز عند تعذّر الوصول
      }
    })();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible' && paperRef.current) {
        void sync(paperRef.current);
      }
    }, 60_000);
    const vis = () => {
      if (document.visibilityState === 'visible' && paperRef.current) {
        void sync(paperRef.current);
      }
    };
    document.addEventListener('visibilitychange', vis);
    return () => {
      aliveRef.current = false;
      clearInterval(t);
      document.removeEventListener('visibilitychange', vis);
    };
  }, [sync]);

  const start = () => {
    const s = createPaper();
    savePaper(s);
    setPaper(s);
    paperRef.current = s;
    setNote('بدأ الحساب الورقي — خط الأساس هو حالة النموذج الآن، وكل إشارة جديدة تُسجل تلقائياً');
    void sync(s);
  };

  const reset = () => {
    try {
      window.localStorage.removeItem(PAPER_STORAGE_KEY);
    } catch {
      // تجاهل
    }
    setConfirmReset(false);
    setPaper(null);
    paperRef.current = null;
    setEvents([]);
    setNote(null);
  };

  const exportJson = () => {
    if (!paper) return;
    try {
      const blob = new Blob([JSON.stringify(paper, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `signal-paper-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setNote('تعذر التصدير على هذا الجهاز');
    }
  };

  const importJson = async (file: File) => {
    try {
      const text = await file.text();
      const s = parseImportedPaper(text);
      if (!s) {
        setNote('ملف غير صالح — يجب أن يكون نسخة تصدير من التداول الورقي');
        return;
      }
      savePaper(s);
      setPaper(s);
      paperRef.current = s;
      setNote('تم استيراد الحساب الورقي بنجاح');
      void sync(s);
    } catch {
      setNote('تعذر قراءة الملف');
    }
  };

  const serverShown = server !== null && serverIgnoredRef.current !== String(server.state.startAt);

  const adoptServer = () => {
    if (!server) return;
    const s = { ...server.state };
    savePaper(s);
    setPaper(s);
    paperRef.current = s;
    setServer(null);
    setNote('عُتمد حساب السيرفر التلقائي — التجميع مستمر 24/7 حتى مع إغلاق التطبيق');
    void sync(s);
  };

  const ignoreServer = () => {
    if (!server) return;
    const key = String(server.state.startAt);
    try {
      window.localStorage.setItem(SERVER_IGNORE_KEY, key);
    } catch {
      // تجاهل
    }
    serverIgnoredRef.current = key;
    setServer(null);
  };

  if (!paper) {
    return (
      <div>
        <div className="section-title" style={{ marginTop: 4 }}>
          التداول الورقي — بوابة المال الحقيقي
          <span className="hint">تسجيل تلقائي لكل إشارة 4 ساعات</span>
        </div>
        <div className="how">
          <p style={{ marginBottom: 8 }}>
            قبل أي أموال حقيقية، يعمل النموذج هنا بحساب ورقي:{' '}
            <span className="num">${PAPER_START_BALANCE.toLocaleString('en-US')}</span> افتراضية،{' '}
            <span className="num">{PAPER_ALLOC_PCT}%</span> من الرصيد لكل مركز، وتكلفة تنفيذ{' '}
            <span className="num">{PAPER_FEES_PCT}%</span> ذهاباً وإياباً — مطابق تماماً لمنهجية
            التحقق المستقل. كل تغيّر لحالة النموذج على شمعة 4 ساعات يُسجل كصفقة حقيقية بسعر
            إغلاق الشمعة بدقة، حتى لو فتحت التطبيق بعد أيام.
          </p>
          <p style={{ fontSize: 11.5, color: 'var(--muted2)', lineHeight: 1.8 }}>
            الهدف: معدل نجاح ≥ <span className="num">{PAPER_TARGET_WINRATE}%</span> خلال{' '}
            <span className="num">{PAPER_GATE_WEEKS}</span> أسابيع ورقية، مع ذاكرة تراكمية لكل
            عملة تحدد أي العملات وصلت لدقة التداول الحقيقي. التخزين على جهازك ويمكن تصديره
            احتياطياً في أي لحظة.
          </p>
        </div>
        {error && <div className="empty">{error}</div>}
        {serverShown && server && (
          <div className="how" style={{ marginTop: 8 }}>
            <p style={{ marginBottom: 8 }}>
              يوجد حساب ورقي تلقائي يعمل على السيرفر بلا توقف حتى مع إغلاق التطبيق — بدأ{' '}
              <span className="num">
                {new Date(server.state.startAt).toLocaleDateString('en-GB')}
              </span>{' '}
              وله <span className="num">{server.state.trades.length}</span> صفقة مغلقة ورصيد{' '}
              <span className="num">${server.state.balance.toFixed(2)}</span>. اعتمده ليصبح حساب
              هذا الجهاز ويتصل بسجل التجميع المستمر على GitHub.
            </p>
            <button className="btn-amber" style={{ width: '100%' }} onClick={adoptServer}>
              اعتماد حساب السيرفر التلقائي
            </button>
            <button
              className="btn-ghost"
              style={{ width: '100%', marginTop: 6 }}
              onClick={ignoreServer}
            >
              تجاهل — حساب جديد على هذا الجهاز
            </button>
          </div>
        )}
        <button className="btn-amber" style={{ width: '100%', marginTop: 4 }} onClick={start}>
          بدء التداول الورقي الآن
        </button>
        <div className="update-line" style={{ marginTop: 8 }}>
          العدّاد يبدأ من لحظة الإنشاء — لا صفقات رجعية حتى يبقى القياس نزيهالاً
        </div>
      </div>
    );
  }

  const coinByName = new Map((data?.coins ?? []).map((c) => [c.symbol, c]));
  const stats = computeStats(paper.trades);
  const coinStats = perCoinStats(paper.trades);
  const points = equityPoints(paper.startAt, PAPER_START_BALANCE, paper.trades);
  const balanceNow =
    paper.balance +
    paper.positions.reduce((acc, p) => {
      const c = coinByName.get(p.symbol);
      const price = c && c.ready && c.price > 0 ? c.price : p.entryPrice;
      return acc + unrealizedUsd(p, price);
    }, 0);
  const realizedPnl = paper.trades.reduce((a, t) => a + t.pnlUsd, 0);
  const days = Math.max(0, (Date.now() - paper.startAt) / 86400000);
  const weekPct = Math.min(100, (days / (PAPER_GATE_WEEKS * 7)) * 100);
  const wrPct =
    stats.winRatePct !== null ? Math.min(100, (stats.winRatePct / PAPER_TARGET_WINRATE) * 100) : 0;
  const qualified = coinStats.filter((c) => c.qualified);
  const nameOf = (sym: string) => coinByName.get(sym)?.nameAr ?? sym.replace('USDT', '');
  const decOf = (sym: string) => coinByName.get(sym)?.decimals ?? 2;
  const balColor = balanceNow >= PAPER_START_BALANCE ? 'var(--green)' : 'var(--red)';
  const recentTrades = [...paper.trades].sort((a, b) => b.exitT - a.exitT).slice(0, 15);

  return (
    <div>
      <div className="section-title" style={{ marginTop: 4 }}>
        التداول الورقي — بوابة المال الحقيقي
        <span className="hint">
          {days < 1 ? 'اليوم الأول' : `${days.toFixed(0)} يوماً`} من أصل{' '}
          {PAPER_GATE_WEEKS * 7} · تحديث كل دقيقة
        </span>
      </div>

      {error && <div className="empty">{error}</div>}
      {serverShown && server && (
        <div className="ev-note">
          يوجد حساب ورقي تلقائي على السيرفر يعمل 24/7 بلا تدخل — بدأ{' '}
          <span className="num">{new Date(server.state.startAt).toLocaleDateString('en-GB')}</span>{' '}
          · <span className="num">{server.state.trades.length}</span> صفقة مغلقة · رصيد{' '}
          <span className="num">${server.state.balance.toFixed(2)}</span>
          <div className="tools-row" style={{ marginTop: 8 }}>
            <button className="btn-amber" onClick={adoptServer}>
              اعتماد حساب السيرفر
            </button>
            <button className="btn-ghost" onClick={ignoreServer}>
              تجاهل
            </button>
          </div>
        </div>
      )}
      {note && (
        <div className="ev-note">
          {note}
          {events.length > 0 && (
            <ul className="ev-list">
              {events.slice(0, 4).map((e, i) => (
                <li key={i}>{e.text}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="stat-grid">
        <div className="stat">
          <div className="v num" style={{ color: balColor }}>
            ${balanceNow.toFixed(2)}
          </div>
          <div className="t">الرصيد الورقي الحالي</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: wrPct >= 100 ? 'var(--green)' : undefined }}>
            {stats.winRatePct !== null ? `${stats.winRatePct.toFixed(1)}%` : '—'}
          </div>
          <div className="t">معدل النجاح (هدف {PAPER_TARGET_WINRATE}%)</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: (stats.pf ?? 0) >= 1 ? 'var(--green)' : 'var(--red)' }}>
            {stats.pf !== null ? stats.pf.toFixed(2) : '—'}
          </div>
          <div className="t">معامل الربح بعد التكلفة</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: (stats.avgNetPct ?? 0) >= 0 ? 'var(--green)' : 'var(--red)' }}>
            {stats.avgNetPct !== null ? `+${stats.avgNetPct.toFixed(2)}%` : '—'}
          </div>
          <div className="t">التوقع لكل صفقة</div>
        </div>
        <div className="stat">
          <div className="v num">
            {stats.trades}
            <span style={{ fontSize: 12, color: 'var(--muted2)' }}> / {paper.positions.length} مفتوحة</span>
          </div>
          <div className="t">صفقات مغلقة · مراكز نشطة</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: realizedPnl >= 0 ? 'var(--green)' : 'var(--red)' }}>
            {realizedPnl >= 0 ? '+' : ''}
            {realizedPnl.toFixed(2)}$
          </div>
          <div className="t">صافي الربح المحقق</div>
        </div>
      </div>

      <div className="goal-card">
        <div className="goal-row">
          <span>التقدم نحو هدف النجاح {PAPER_TARGET_WINRATE}%</span>
          <span className="num">
            {stats.winRatePct !== null ? `${stats.winRatePct.toFixed(1)}%` : '—'} / {PAPER_TARGET_WINRATE}%
          </span>
        </div>
        <Progress pct={wrPct} color={wrPct >= 100 ? 'var(--green)' : 'var(--amber)'} />
        <div className="goal-row" style={{ marginTop: 10 }}>
          <span>مدة إثبات الأهلية ({PAPER_GATE_WEEKS} أسابيع ورقية)</span>
          <span className="num">
            {days.toFixed(0)} / {PAPER_GATE_WEEKS * 7} يوماً
          </span>
        </div>
        <Progress pct={weekPct} color="var(--blue)" />
        <div className="goal-note">
          عملات مؤهلة للتداول الحقيقي (نجاح ≥ {PAPER_TARGET_WINRATE}% مع {PAPER_MIN_SAMPLES}+ صفقات):{' '}
          <span className="num" style={{ fontWeight: 700 }}>
            {qualified.length}
          </span>{' '}
          من {coinStats.length}
        </div>
      </div>

      {paper.positions.length > 0 && (
        <>
          <div className="section-title">
            المراكز المفتوحة
            <span className="hint">{paper.positions.length} مركز نشط</span>
          </div>
          <div className="mem-coins">
            {paper.positions.map((p) => (
              <PositionRow key={p.symbol} p={p} coin={coinByName.get(p.symbol)} />
            ))}
          </div>
        </>
      )}

      <div className="section-title">منحنى الرصيد</div>
      <EquitySpark points={points} />

      <div className="section-title">
        الصفقات المغلقة
        <span className="hint">آخر 15 صفقة من {stats.trades}</span>
      </div>
      {recentTrades.length === 0 ? (
        <div className="empty">لا صفقات مغلقة بعد — تُسجل تلقائياً عند تغيّر حالة النموذج</div>
      ) : (
        <div className="trades-list">
          {recentTrades.map((t, i) => (
            <TradeRow key={`${t.symbol}-${t.exitT}-${i}`} t={t} name={nameOf(t.symbol)} />
          ))}
        </div>
      )}

      <div className="section-title">
        الذاكرة التراكمية لكل عملة
        <span className="hint">دقة النموذج المُقاسة فعلياً لكل عملة</span>
      </div>
      {coinStats.length === 0 ? (
        <div className="empty">تتراكم الإحصاءات مع أول صفقات مغلقة</div>
      ) : (
        <div className="mem-coins">
          {coinStats.map((c) => (
            <div key={c.symbol} className="mem-coin">
              <div className="row1">
                <span className="n">{nameOf(c.symbol)}</span>
                <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  {c.qualified && <span className="tag tag-learn">مؤهلة</span>}
                  <span
                    className="num"
                    style={{
                      fontWeight: 700,
                      color:
                        (c.winRatePct ?? 0) >= PAPER_TARGET_WINRATE
                          ? 'var(--green)'
                          : (c.winRatePct ?? 0) >= 50
                            ? undefined
                            : 'var(--red)',
                    }}
                  >
                    {c.winRatePct !== null ? `${c.winRatePct.toFixed(0)}%` : '—'}
                  </span>
                </span>
              </div>
              <div className="acc-row">
                <span className="num">
                  {c.trades} صفقة ({c.wins} ربح / {c.losses} خسارة)
                </span>
                <span className="num">
                  توقع{' '}
                  <span className={((c.avgNetPct ?? 0) >= 0 ? 'up' : 'down')}>
                    {c.avgNetPct !== null ? `${c.avgNetPct >= 0 ? '+' : ''}${c.avgNetPct.toFixed(2)}%` : '—'}
                  </span>
                  · PF {c.pf !== null ? c.pf.toFixed(2) : '∞'}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="how">
        <p style={{ marginBottom: 8 }}>
          مسار الوصول إلى المال الحقيقي بنسبة الهدف:
        </p>
        <p style={{ fontSize: 11.5, color: 'var(--muted2)', lineHeight: 1.8 }}>
          1) إثبات {PAPER_GATE_WEEKS} أسابيع ورقية بلا تدخل يدوي · 2) معدل نجاح إجمالي ≥ {PAPER_TARGET_WINRATE}% أو
          قائمة عملات مؤهلة بنفس الدقة · 3) التداول الحقيقي يبدأ بالعملات المؤهلة فقط وبأصغر حجم
          مركز · 4) أي تراجع عن الهدف يعيد العدّاد للتداول الورقي. أساس المقارنة: التحقق المستقل
          أظهر معدل نجاح 54.2% بمعامل ربح 2.55 — هدف 80% طموح يُقاس ولا يُفترض، والذاكرة التراكمية
          هنا هي الأداة التي تكشف أي العملات تستحق الحقيقي أولاً.
        </p>
      </div>

      <div className="tools-row">
        <button className="btn-ghost" onClick={() => void sync(paper)}>
          <IconRefresh />
          مزامنة الآن
        </button>
        <button className="btn-ghost" onClick={exportJson}>
          تصدير نسخة
        </button>
        <button className="btn-ghost" onClick={() => fileRef.current?.click()}>
          استيراد
        </button>
        <button
          className={confirmReset ? 'btn-danger' : 'btn-ghost'}
          onClick={() => (confirmReset ? reset() : setConfirmReset(true))}
        >
          {confirmReset ? 'تأكيد التصفير؟' : 'تصفير'}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void importJson(f);
            e.target.value = '';
          }}
        />
      </div>

      <div className="update-line">
        آخر مزامنة {new Date(paper.updatedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} ·
        حساب ورقي على جهازك — نتائج تاريخية لا تضمن أداءً مستقبلياً
      </div>
    </div>
  );
}
