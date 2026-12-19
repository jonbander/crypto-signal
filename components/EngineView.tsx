'use client';

import { useEffect, useState } from 'react';
import { type EngineData, fmtTime } from './types';

function Curve({ points }: { points: number[] }) {
  if (points.length < 2) {
    return <div className="empty">لا توجد إشارات محسومة كفاية لرسم المنحنى بعد</div>;
  }
  const w = 320;
  const h = 110;
  const min = Math.min(0, ...points);
  const max = Math.max(0, ...points);
  const span = max - min || 1;
  const pts = points
    .map((v, i) => `${((i / (points.length - 1)) * w).toFixed(1)},${(h - ((v - min) / span) * h).toFixed(1)}`)
    .join(' ');
  const zeroY = h - ((0 - min) / span) * h;
  const up = (points[points.length - 1] ?? 0) >= 0;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ width: '100%', height: 110, display: 'block' }}>
      <line x1="0" x2={w} y1={zeroY} y2={zeroY} stroke="#2b3139" strokeDasharray="4 3" strokeWidth="1" />
      <polyline points={pts} fill="none" stroke={up ? 'var(--green)' : 'var(--red)'} strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}

function DropAccRow({ title, ok, total, color }: { title: string; ok: number; total: number; color: string }) {
  const pct = total > 0 ? Math.round((ok / total) * 100) : null;
  return (
    <div style={{ marginBottom: 10 }}>
      <div className="acc-row" style={{ marginBottom: 4 }}>
        <span>{title}</span>
        <span className="num">
          {pct !== null ? `${pct}%` : '—'} · {ok}/{total}
        </span>
      </div>
      <div className="acc-bar">
        <div className="acc-fill" style={{ width: `${pct ?? 0}%`, background: color }} />
      </div>
    </div>
  );
}

export default function EngineView() {
  const [data, setData] = useState<EngineData | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch('/api/engine', { cache: 'no-store' });
        const json = (await res.json()) as EngineData;
        if (alive && json && json.global) setData(json);
      } catch {
        /* تجاهل */
      }
    };
    void load();
    const t = setInterval(load, 30_000);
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
  const d = g.drop;
  const dropN = d.oppTotal + d.collTotal;
  const dropAcc =
    dropN > 0 ? Math.round(((d.oppOk + d.collOk) / dropN) * 100) : null;
  const curveLast = data.curve.length > 0 ? data.curve[data.curve.length - 1] : null;

  return (
    <div>
      <div className="section-title" style={{ marginTop: 4 }}>
        أداء المحرك والتدريب الذاتي
        <span className="hint">آخر حساب {fmtTime(g.updatedAt)}</span>
      </div>

      <div className="how">
        <p style={{ marginBottom: 8 }}>
          هذه الشاشة تعرض نتيجة ما تعلمه المحرك من ذاكرته: مع كل إشارة محسومة يقيس أي مؤشر كان
          موافقاً للصواب، ويقترح تعديل أوزان كل عملة بخطوات صغيرة محدودة، ولا يعتمد التعديل إلا إذا
          تفوق على الأوزان القديمة في إعادة اختبار الإشارات السابقة. كذلك يقيس دقة قراءة الهبوط:
          هل كانت «الفرصة الصحية» ترتد فعلاً؟ وهل استمر «الانهيار» المحتمل في الهبوط؟
        </p>
      </div>

      <div className="stat-grid">
        <div className="stat">
          <div className="v num" style={{ color: g.accuracy !== null && g.accuracy >= 50 ? 'var(--green)' : 'var(--red)' }}>
            {g.accuracy !== null ? `${g.accuracy}%` : '—'}
          </div>
          <div className="t">الدقة الإجمالية</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: 'var(--blue)' }}>{g.decided}</div>
          <div className="t">إشارة محسومة</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: curveLast !== null && curveLast >= 0 ? 'var(--green)' : 'var(--red)' }}>
            {curveLast !== null ? `${curveLast >= 0 ? '+' : ''}${curveLast}%` : '—'}
          </div>
          <div className="t">الأثر التراكمي</div>
        </div>
        <div className="stat">
          <div className="v num">{g.profitFactor !== null ? g.profitFactor : '—'}</div>
          <div className="t">معامل الربح (بعد الرسوم: {g.profitFactorNet !== null ? g.profitFactorNet : '—'})</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: (g.expectancy ?? 0) >= 0 ? 'var(--green)' : 'var(--red)' }}>
            {g.expectancy !== null ? `${g.expectancy >= 0 ? '+' : ''}${g.expectancy}%` : '—'}
          </div>
          <div className="t">التوقع لكل صفقة (بعد الرسوم: {g.expectancyNet !== null ? `${g.expectancyNet >= 0 ? '+' : ''}${g.expectancyNet}%` : '—'})</div>
        </div>
        <div className="stat">
          <div className="v num" style={{ color: dropAcc !== null && dropAcc >= 50 ? 'var(--green)' : dropAcc !== null ? 'var(--red)' : 'var(--muted2)' }}>
            {dropAcc !== null ? `${dropAcc}%` : '—'}
          </div>
          <div className="t">دقة قراءة الهبوط</div>
        </div>
      </div>

      <div className="curve-box">
        <div className="section-title" style={{ margin: '0 0 8px' }}>
          منحنى الأثر التراكمي للتوصيات
          <span className="hint">% لكل صفقة محسومة</span>
        </div>
        <Curve points={data.curve} />
      </div>

      <div className="section-title">
        دقة مصنف الهبوط (فرصة أم انهيار؟)
        <span className="hint">تُقاس من نتائج السعر الفعلية</span>
      </div>
      <div className="mem-coin">
        <DropAccRow title="تصنيف «فرصة شراء صحية» ارتد فعلاً" ok={d.oppOk} total={d.oppTotal} color="var(--green)" />
        <DropAccRow title="تصنيف «احتمال انهيار» استمر في الهبوط" ok={d.collOk} total={d.collTotal} color="var(--red)" />
        {dropN === 0 && (
          <div className="empty" style={{ padding: '10px 0' }}>
            سيبدأ القياس تلقائياً بعد صدور توصيات داخل سياقات هبوط
          </div>
        )}
      </div>

      <div className="section-title">
        حالة التدريب الذاتي لكل عملة
        <span className="hint">
          {data.learning.coinsAdopted > 0
            ? `المحرك كيّف أوزانه على ${data.learning.coinsAdopted} عملة`
            : `التعلم يبدأ بعد ${data.learning.minSamples} إشارة محسومة لكل عملة`}
        </span>
      </div>
      <div className="mem-coins">
        {data.perCoin.map((c) => {
          const acc = c.accuracy;
          const dn = c.drop.oppTotal + c.drop.collTotal;
          const dAcc = dn > 0 ? Math.round(((c.drop.oppOk + c.drop.collOk) / dn) * 100) : null;
          return (
            <div className="mem-coin" key={c.symbol}>
              <div className="row1">
                <span className="n">{c.nameAr}</span>
                <span style={{ display: 'inline-flex', gap: 6 }}>
                  <span className={`tag ${c.learning.adopted ? 'tag-learn' : 'tag-base'}`}>
                    {c.learning.adopted ? 'أوزان متعلمة' : 'أوزان أساسية'}
                  </span>
                  <span className="trust-chip">ثقة ×<span className="num">{c.trust.toFixed(2)}</span></span>
                </span>
              </div>
              <div className="acc-bar">
                <div
                  className="acc-fill"
                  style={{ width: `${acc ?? 0}%`, background: acc === null ? 'var(--muted2)' : acc >= 50 ? 'var(--green)' : 'var(--red)' }}
                />
              </div>
              <div className="acc-row">
                <span>
                  <span className="num">{c.wins}</span> صحيحة · <span className="num">{c.losses}</span> خاطئة · معامل ربح{' '}
                  <span className="num">{c.profitFactor ?? '—'}</span> · توقع <span className="num">{c.expectancy !== null ? `${c.expectancy >= 0 ? '+' : ''}${c.expectancy}%` : '—'}</span>
                </span>
                <span className="num">
                  {c.decided} محسومة · الدقة {acc !== null ? `${acc}%` : '—'}
                </span>
              </div>
              <div className="acc-row" style={{ marginTop: 4 }}>
                <span>
                  عينة التعلم <span className="num">{c.learning.samples}</span>
                  {c.learning.accBase !== null && (
                    <>
                      {' '}· دقة الأساس <span className="num">{c.learning.accBase}%</span>
                      {c.learning.accLearned !== null && (
                        <>
                          {' '}→ المتعلمة <span className="num">{c.learning.accLearned}%</span>
                        </>
                      )}
                    </>
                  )}
                </span>
                <span className="num">قراءة الهبوط {dAcc !== null ? `${dAcc}%` : '—'}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
