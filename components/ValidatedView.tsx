'use client';

import { useEffect, useState } from 'react';
import { type StrategyData, type StrategyCoinView, fmtPrice, fmtTime } from './types';
import { IconBuy, IconSell, IconWait } from './icons';

function sideChip(c: StrategyCoinView) {
  if (c.side === 'LONG') {
    return (
      <span className="badge buy">
        <IconBuy size={13} />
        شراء
      </span>
    );
  }
  if (c.side === 'SHORT') {
    return (
      <span className="badge sell">
        <IconSell size={13} />
        بيع
      </span>
    );
  }
  return (
    <span className="badge wait">
      <IconWait size={13} />
      خارج السوق
    </span>
  );
}

function CoinRow({ c }: { c: StrategyCoinView }) {
  const emaCls = c.gapPct > 0 ? 'up' : c.gapPct < 0 ? 'down' : 'flat';
  return (
    <div className="mem-coin">
      <div className="row1">
        <span className="n">{c.nameAr}</span>
        <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          {c.newSignal && <span className="tag tag-learn">إشارة جديدة</span>}
          {sideChip(c)}
        </span>
      </div>
      <div className="acc-row">
        <span>
          <span className="num">${fmtPrice(c.price, c.decimals)}</span>
          {' · '}الفارق بين المتوسطين{' '}
          <span className={`num ${emaCls}`}>
            {isFinite(c.gapPct) ? `${c.gapPct > 0 ? '+' : ''}${c.gapPct.toFixed(2)}%` : '—'}
          </span>
        </span>
        <span className="num">
          {c.sinceT ? `الحالة منذ ${fmtTime(c.sinceT)} (${c.barsHeld} شمعة 4 ساعات)` : '—'}
        </span>
      </div>
      <div className="acc-row" style={{ marginTop: 4 }}>
        <span>
          التقلب <span className="num">{isFinite(c.atrPct) ? `${c.atrPct.toFixed(2)}%` : '—'}</span>
          {' '}مقابل وسيطه{' '}
          <span className="num">{isFinite(c.atrMedianPct) ? `${c.atrMedianPct.toFixed(2)}%` : '—'}</span>
          {' · '}
          <span style={{ color: c.volActive ? 'var(--green)' : 'var(--muted2)' }}>
            {c.volActive ? 'مرشح التقلب مفعل' : 'مرشح التقلب معطل'}
          </span>
        </span>
        <span className="num">آخر شمعة مغلقة {fmtTime(c.lastBarT)}</span>
      </div>
      <div style={{ marginTop: 6, fontSize: 11.5, lineHeight: 1.7, color: 'var(--muted)' }}>{c.note}</div>
    </div>
  );
}

export default function ValidatedView() {
  const [data, setData] = useState<StrategyData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch('/api/strategy', { cache: 'no-store' });
        const json = (await res.json()) as StrategyData & { error?: string };
        if (alive && json && json.coins) {
          setData(json);
          setError(null);
        } else if (alive) {
          setError(json?.error ?? 'تعذر جلب حالة النموذج');
        }
      } catch {
        if (alive) setError('تعذر الاتصال — سيعاد المحاولة تلقائياً');
      }
    };
    void load();
    const t = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (!data) {
    return (
      <div>
        {error && <div className="empty">{error}</div>}
        <div className="skeleton sk-card" />
        <div className="skeleton sk-card" />
        <div className="skeleton sk-card" />
      </div>
    );
  }

  const v = data.validation;
  return (
    <div>
      <div className="section-title" style={{ marginTop: 4 }}>
        النموذج المدقق — {v.model}
        <span className="hint">تحديث كل دقيقة · قرار عند إغلاق شمعة 4 ساعات</span>
      </div>

      <div className="stat-grid">
        <div className="stat">
          <div className="v num" style={{ color: 'var(--green)' }}>{v.profitFactor}</div>
          <div className="t">معامل الربح (اختبار مستقل)</div>
        </div>
        <div className="stat">
          <div className="v num">{v.trades}</div>
          <div className="t">صفقة في الفترة المستقلة</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: 'var(--green)' }}>+{v.expectancyPct}%</div>
          <div className="t">التوقع لكل صفقة بعد التكلفة</div>
        </div>
        <div className="stat">
          <div className="v num">{v.winRatePct}%</div>
          <div className="t">نسبة الصفقات الرابحة</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: 'var(--green)' }}>{v.pfAtCost50}</div>
          <div className="t">معامل الربح عند تكلفة 0.50%</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: 'var(--red)' }}>{v.marketBasketPct}%</div>
          <div className="t">سلة العملات نفسها في الفترة ذاتها</div>
        </div>
      </div>

      <div className="how">
        <p style={{ marginBottom: 8 }}>
          نموذج توقيت من طبقة 4 ساعات: يتبع الاتجاه عبر مقارنة EMA100 مع EMA400 على إغلاقات
          4 ساعات، ولا يدخل السوق إلا عندما تكون نسبة التقلب الحقيقي ATR14 فوق وسيطها المتحرك
          (365 شمعة ≈ 60 يوماً) — أي عند توسع النطاق. الدخول والخروج عند إغلاق الشمعة، بلا وقف
          ثابت. تم اختياره من بحث منهجي على أكثر من مئة تكوين، واجتاز فترة اختبار مستقلة{' '}
          {v.oosWindow} لم تُستخدم في تطويره إطلاقاً.
        </p>
        <p style={{ fontSize: 11.5, color: 'var(--muted2)', lineHeight: 1.8 }}>
          {v.notes.map((n, i) => (
            <span key={i}>
              {i > 0 && ' · '}
              {n}
            </span>
          ))}
        </p>
      </div>

      <div className="section-title" style={{ marginTop: 4 }}>
        الحالة الحالية لكل عملة
        <span className="hint">
          {data.coins.filter((c) => c.side === 'LONG').length} شراء ·{' '}
          {data.coins.filter((c) => c.side === 'SHORT').length} بيع ·{' '}
          {data.coins.filter((c) => c.side === 'FLAT').length} خارج السوق
        </span>
      </div>
      <div className="mem-coins">
        {data.coins.map((c) => (
          <CoinRow key={c.symbol} c={c} />
        ))}
      </div>

      <div className="update-line">
        منطق البحث والتوثيق الكامل في docs/validation-2026-12.md · آخر تحديث{' '}
        {data.updatedAt ? new Date(data.updatedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '—'}
      </div>
    </div>
  );
}
