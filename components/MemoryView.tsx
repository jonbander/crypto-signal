'use client';

import { useEffect, useState } from 'react';
import { type MemoryData, fmtPrice, fmtTime, statusAr } from './types';

export default function MemoryView({ onOpenCoin }: { onOpenCoin?: (s: string) => void }) {
  const [data, setData] = useState<MemoryData | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch('/api/memory', { cache: 'no-store' });
        const json = (await res.json()) as MemoryData;
        if (alive && json && json.global) setData(json);
      } catch {
        /* تجاهل */
      }
    };
    void load();
    const t = setInterval(load, 20_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (!data) {
    return (
      <div>
        <div className="skeleton sk-card" />
        <div className="skeleton sk-card" />
        <div className="skeleton sk-card" />
      </div>
    );
  }

  const g = data.global;

  return (
    <div>
      <div className="section-title" style={{ marginTop: 4 }}>
        الذاكرة المتراكمة للنموذج
        <span className="hint">آخر بناء {fmtTime(g.updatedAt)}</span>
      </div>

      <div className="how">
        <p style={{ marginBottom: 8 }}>
          كل إشارة شراء/بيع يصدرها النموذج تُسجَّل لحظة صدورها، ثم تُقارن بحركة السعر الفعلية على
          مدى ساعتين (8 شموع × 15 دقيقة): إن لمس السعر الهدف أولاً تُحتسب <b>صحيحة</b>، وإن لمس
          الوقف تُحتسب <b>خاطئة</b>. دقة كل عملة تتحول إلى درجة ثقة تُعدِّل جرأة النموذج على
          العملة نفسها مستقبلاً.
        </p>
      </div>

      {data.model && (
        <div className="how" style={{ marginTop: 8 }}>
          <p style={{ marginBottom: 6 }}>
            <b>ارتباط الذاكرة بالنموذج:</b> {data.model.engine} — {data.model.factors}. عتبة
            التوصية <span className="num">{data.model.threshold}</span> · أفق التقييم{' '}
            <span className="num">{data.model.horizonBars}</span> شموع ×{' '}
            <span className="num">{data.model.horizonInterval}</span> · تهدئة{' '}
            <span className="num">{data.model.cooldownMinutes}</span> دقيقة · حد{' '}
            <span className="num">{data.model.maxSignalsPerCoin}</span> إشارة لكل عملة.
          </p>
          <p style={{ fontSize: 11, color: 'var(--muted2)', lineHeight: 1.8 }}>
            {data.model.dataSource}. النموذج المدقق المرتبط: {data.model.validatedModel} (
            <span className="num">{data.model.validationDoc}</span>). الذاكرة تُحفظ تلقائياً على
            GitHub في <span className="num">data/memory.json</span> مع سجل مقروء في{' '}
            <span className="num">data/MEMORY.md</span> — وسجل التثبيتات هو تاريخها الكامل.
          </p>
        </div>
      )}

      <div className="stat-grid">
        <div className="stat">
          <div className="v num">{g.total}</div>
          <div className="t">إشارة مسجلة</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: g.accuracy !== null && g.accuracy >= 50 ? 'var(--green)' : 'var(--red)' }}>
            {g.accuracy !== null ? `${g.accuracy}%` : '—'}
          </div>
          <div className="t">دقة إجمالية</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: 'var(--blue)' }}>{g.open}</div>
          <div className="t">قيد المتابعة</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: 'var(--green)' }}>{g.wins}</div>
          <div className="t">صحيحة</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: 'var(--red)' }}>{g.losses}</div>
          <div className="t">خاطئة</div>
        </div>
        <div className="stat">
          <div className="v num">{g.neutral}</div>
          <div className="t">محايدة</div>
        </div>
      </div>

      <div className="section-title">
        دقة النموذج لكل عملة
        <span className="hint">درجة الثقة تُطبَّق على توصيات العملة</span>
      </div>
      <div className="mem-coins">
        {data.perCoin.map((c) => {
          const acc = c.accuracy;
          return (
            <div className="mem-coin" key={c.symbol}>
              <div className="row1">
                <span className="n">{c.nameAr}</span>
                <span className="trust-chip">
                  ثقة النموذج ×<span className="num">{c.trust.toFixed(2)}</span>
                </span>
              </div>
              <div className="acc-bar">
                <div className="acc-fill" style={{ width: `${acc ?? 0}%`, background: acc === null ? 'var(--muted2)' : acc >= 50 ? 'var(--green)' : 'var(--red)' }} />
              </div>
              <div className="acc-row">
                <span>
                  <span className="num">{c.wins}</span> صحيحة · <span className="num">{c.losses}</span> خاطئة ·{' '}
                  <span className="num">{c.open}</span> متابعة
                </span>
                <span className="num">
                  {c.total} إشارة · الدقة {acc !== null ? `${acc}%` : 'قيد التكوين'}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      <div className="section-title">
        أحدث الإشارات المسجلة
        <span className="hint">السجل الحي للذاكرة</span>
      </div>
      <div className="mem-coin" style={{ overflowX: 'auto' }}>
        <table className="sig-table">
          <thead>
            <tr>
              <th>العملة</th>
              <th>الإشارة</th>
              <th>الوقت</th>
              <th>الدخول</th>
              <th>النتيجة</th>
              <th>الأثر</th>
            </tr>
          </thead>
          <tbody>
            {data.recent.map((s) => (
              <tr key={s.id} style={{ cursor: onOpenCoin ? 'pointer' : 'default' }} onClick={() => onOpenCoin?.(s.symbol)}>
                <td>{s.symbol.replace('USDT', '')}</td>
                <td style={{ color: s.action === 'BUY' ? 'var(--green)' : 'var(--red)', fontWeight: 700, fontSize: 10 }}>
                  {s.action === 'BUY' ? 'شراء' : 'بيع'}
                </td>
                <td className="num">{fmtTime(s.time).split(' · ')[0]}</td>
                <td className="num">{fmtPrice(s.entry)}</td>
                <td className={`st-${s.status}`}>{statusAr(s.status)}</td>
                <td className="num">{s.pnlPct !== undefined ? (s.pnlPct >= 0 ? '+' : '') + s.pnlPct.toFixed(2) + '%' : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
