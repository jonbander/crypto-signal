'use client';

import { useEffect, useState } from 'react';
import Chart from './Chart';
import { IconBack, IconBuy, IconSell, IconWait } from './icons';
import {
  type AnalyzeData,
  type Verdict,
  dropClass,
  fmtPct,
  fmtPrice,
  fmtTime,
  fmtVol,
  verdictAr,
} from './types';

const TFS = [
  { id: '15m', ar: '15 د' },
  { id: '1h', ar: '1 س' },
  { id: '4h', ar: '4 س' },
  { id: '1d', ar: 'يوم' },
];

function MiniSpark({ data, color }: { data: number[]; color: string }) {
  if (!data || data.length < 2) return null;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const w = 54;
  const h = 22;
  const pts = data
    .map((v, i) => `${(i / (data.length - 1)) * w},${h - ((v - min) / (max - min || 1)) * h}`)
    .join(' ');
  return <svg viewBox={`0 0 ${w} ${h}`} className="spark"><polyline points={pts} fill="none" stroke={color} strokeWidth="1.4" /></svg>;
}

export { MiniSpark };

function DecisionCard({ d, coin, trust }: { d: AnalyzeData['decision']; coin: AnalyzeData['coin']; trust: number }) {
  const v: Verdict = d.action;
  const cls = v === 'BUY' ? 'buy' : v === 'SELL' ? 'sell' : 'wait';
  return (
    <div className={`decision-card ${cls}`}>
      <div className="dec-head">
        <div className="dec-action">
          <div className={`dec-icon ${cls}`}>
            {v === 'BUY' ? <IconBuy /> : v === 'SELL' ? <IconSell /> : <IconWait />}
          </div>
          <div>
            <div className="dec-label">توصية النموذج: {verdictAr(v)}</div>
            <div className="dec-sub">
              {v === 'WAIT'
                ? 'المراقبة مستمرة — لا دخول الآن'
                : `دخول ${v === 'BUY' ? 'شراء' : 'بيع'} ${coin.nameAr} عند السعر الحالي`}
            </div>
          </div>
        </div>
        <div className="sig-conf" style={{ textAlign: 'center' }}>
          <div style={{ fontSize: 17, fontWeight: 700 }}>{d.agreement}%</div>
          <div style={{ fontSize: 9.5, color: 'var(--muted)' }}>اتفاق المؤشرات</div>
        </div>
      </div>

      <div className="conf-block">
        <div className="conf-top">
          <span>نسبة الثقة</span>
          <span className="v">
            <span className="num">{d.confidence}%</span>
            {trust !== 1 && (
              <span style={{ fontSize: 10, color: 'var(--muted)', marginInlineStart: 6 }}>
                (خام <span className="num">{d.rawConfidence}%</span> × ذاكرة <span className="num">{trust.toFixed(2)}</span>)
              </span>
            )}
          </span>
        </div>
        <div className="conf-bar">
          <div className={`conf-fill ${cls}`} style={{ width: `${d.confidence}%` }} />
        </div>
      </div>

      <ul className="reasons">
        {d.reasons.map((r, i) => (
          <li key={i}>{r}</li>
        ))}
      </ul>

      {d.levels && (
        <>
          <div className="levels">
            <div className="level">
              <div className="t">{v === 'BUY' ? 'سعر الدخول' : 'سعر الدخول'}</div>
              <div className="v num">{fmtPrice(d.levels.entry, coin.decimals)}</div>
            </div>
            <div className="level">
              <div className="t">الهدف</div>
              <div className="v num" style={{ color: 'var(--green)' }}>
                {fmtPrice(d.levels.target, coin.decimals)}
              </div>
            </div>
            <div className="level">
              <div className="t">وقف الخسارة</div>
              <div className="v num" style={{ color: 'var(--red)' }}>
                {fmtPrice(d.levels.stop, coin.decimals)}
              </div>
            </div>
          </div>
          <div className="rr-note">
            نسبة العائد إلى المخاطرة <span className="num">{d.levels.riskReward}:1</span> — أفق المتابعة ساعتان (8 شموع × 15 دقيقة)
          </div>
        </>
      )}
    </div>
  );
}

export default function CoinDetail({
  symbol,
  onClose,
}: {
  symbol: string;
  onClose: () => void;
}) {
  const [tf, setTf] = useState('15m');
  const [data, setData] = useState<AnalyzeData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(`/api/analyze?symbol=${symbol}&tf=${tf}`, { cache: 'no-store' });
        const json = (await res.json()) as AnalyzeData;
        if (!alive) return;
        if (json && json.coin) {
          setData(json);
          setError(null);
        } else {
          setError((json as { error?: string }).error ?? 'تعذر جلب التحليل');
        }
      } catch {
        if (alive) setError('تعذر الاتصال بالخدمة');
      }
    };
    void load();
    const timer = setInterval(load, 15_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [symbol, tf]);

  return (
    <div className="sheet">
      <div className="sheet-header">
        <button className="back-btn" onClick={onClose} aria-label="رجوع">
          <IconBack />
        </button>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 15, fontWeight: 700 }}>{data?.coin.nameAr ?? '...'}</div>
          <div style={{ fontSize: 10.5, color: 'var(--muted)' }}>
            {symbol.replace('USDT', '')}/USDT · مراقبة <span className="num">{data?.monitor.candlesSeen ?? 0}</span> شمعة
          </div>
        </div>
        <div className={`live-dot ${data?.source === 'sim' ? 'sim' : ''}`}>
          <span className="dot" />
          {data?.source === 'sim' ? 'محاكاة' : 'بيانات حية'}
        </div>
      </div>

      <div className="sheet-body">
        {error && <div className="empty">{error}</div>}
        {!data && !error && (
          <div>
            <div className="skeleton sk-card" />
            <div className="skeleton" style={{ height: 120, marginBottom: 10 }} />
            <div className="skeleton" style={{ height: 90 }} />
          </div>
        )}

        {data && (
          <>
            <div className="big-price">
              <span className="p num">${fmtPrice(data.price, data.coin.decimals)}</span>
              <span className={`chg num ${data.change24h >= 0 ? 'up' : 'down'}`}>
                {fmtPct(data.change24h)}
              </span>
            </div>
            <div style={{ fontSize: 11, color: 'var(--muted)' }}>
              حجم 24 ساعة <span className="num">{fmtVol(data.vol24h)}</span> · آخر تحديث{' '}
              <span className="num">{fmtTime(data.updatedAt)}</span>
            </div>

            <div className="tf-row">
              {TFS.map((t) => (
                <button
                  key={t.id}
                  className={`tf ${tf === t.id ? 'active' : ''}`}
                  onClick={() => setTf(t.id)}
                >
                  {t.ar}
                </button>
              ))}
            </div>

            <div className="chart-box">
              <Chart candles={data.chart.candles} />
              <div className="update-line">تحديث تلقائي كل 15 ثانية · إطار الرسم {data.chart.tfAr}</div>
              <div className="update-line" dir="ltr">
                <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <span style={{ width: 14, height: 2, background: '#f0b90b', borderRadius: 2 }} />
                  EMA9
                </span>
                <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <span style={{ width: 14, height: 2, background: '#3273f6', borderRadius: 2 }} />
                  EMA21
                </span>
                <span style={{ color: 'var(--muted2)', fontSize: 9.5 }}>أخضر صاعد · أحمر هابط</span>
              </div>
            </div>

            <DecisionCard d={data.decision} coin={data.coin} trust={data.memory.stats.trust} />

            {data.context && data.context.verdict !== 'none' && (
              <div className={`ctx-box ${dropClass(data.context.verdict)}`}>
                <h3>سياق الهبوط: {data.context.label}</h3>
                <p>
                  قراءة النموذج لحركة السعر الأخيرة — عمق الهبوط{' '}
                  <span className="num">{data.context.features?.dropAtr ?? '—'}×ATR</span> ودرجة السياق{' '}
                  <span className="num">{data.context.score}</span> (من -1 انهيار إلى +1 فرصة صحية).
                </p>
                {data.context.reasons.length > 0 && (
                  <ul>
                    {data.context.reasons.map((r, i) => (
                      <li key={i}>{r}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {data.decision.guard && (
              <div className="how" style={{ borderColor: 'rgba(246,70,93,0.35)' }}>
                <h3 style={{ color: 'var(--red)' }}>حارس التقلب</h3>
                <p>{data.decision.guard}</p>
              </div>
            )}

            <div className="section-title">
              المؤشرات الفنية
              <span className="hint">
                {data.decision.weightsUsed === 'learned' ? (
                  <span className="learn-chip">أوزان متعلمة نشطة</span>
                ) : (
                  'إطار 15 دقيقة — أساس القرار'
                )}
              </span>
            </div>
            {data.decision.factors.map((f) => (
              <div className="factor" key={f.key}>
                <div className="f-mid">
                  <div className="f-name">{f.label}</div>
                  <div className="f-note">{f.note}</div>
                </div>
                <div style={{ textAlign: 'center', minWidth: 64 }}>
                  <div className="f-val">{f.display}</div>
                  <div style={{ fontSize: 9.5, color: 'var(--muted2)', marginTop: 2 }}>وزن <span className="num">{f.weight.toFixed(1)}</span></div>
                </div>
                <span className={`mini-badge ${f.verdict === 'BUY' ? 'buy' : f.verdict === 'SELL' ? 'sell' : 'wait'}`}>
                  {verdictAr(f.verdict)}
                </span>
              </div>
            ))}

            <div className="section-title">
              ذاكرة النموذج على {data.coin.nameAr}
              <span className="hint">
                {data.memory.stats.total} إشارة مسجلة ·{' '}
                {data.memory.stats.accuracy !== null ? (
                  <>دقة <span className="num">{data.memory.stats.accuracy}%</span></>
                ) : (
                  'دقة قيد التكوين'
                )}
              </span>
            </div>
            <div className="stat-grid">
              <div className="stat">
                <div className="v num" style={{ color: 'var(--green)' }}>{data.memory.stats.wins}</div>
                <div className="t">صحيحة</div>
              </div>
              <div className="stat">
                <div className="v num" style={{ color: 'var(--red)' }}>{data.memory.stats.losses}</div>
                <div className="t">خاطئة</div>
              </div>
              <div className="stat">
                <div className="v num" style={{ color: 'var(--blue)' }}>{data.memory.stats.open}</div>
                <div className="t">قيد المتابعة</div>
              </div>
            </div>

            {data.learning && data.learning.samples > 0 && (
              <div className="acc-row" style={{ marginBottom: 10 }}>
                <span>
                  التدريب الذاتي: عينة <span className="num">{data.learning.samples}</span> إشارة
                  {data.learning.accBase !== null && (
                    <>
                      {' '}· دقة الأساس <span className="num">{data.learning.accBase}%</span>
                      {data.learning.accLearned !== null && (
                        <>
                          {' '}→ المتعلمة <span className="num">{data.learning.accLearned}%</span>
                        </>
                      )}
                    </>
                  )}
                  {' '}
                  {data.learning.adopted ? '— الأوزان المتعلمة نشطة' : '— لم يبلغ التفوق بعد'}
                </span>
              </div>
            )}

            {data.memory.drop && (data.memory.drop.oppTotal + data.memory.drop.collTotal > 0) && (
              <div className="acc-row" style={{ marginBottom: 10 }}>
                <span>
                  دقة قراءة الهبوط هنا: فرصة <span className="num">{data.memory.drop.oppOk}/{data.memory.drop.oppTotal}</span>{' '}
                  · انهيار <span className="num">{data.memory.drop.collOk}/{data.memory.drop.collTotal}</span>
                </span>
              </div>
            )}

            {data.memory.recentSignals.length > 0 && (
              <div className="mem-coin">
                <table className="sig-table">
                  <thead>
                    <tr>
                      <th>الوقت</th>
                      <th>الإشارة</th>
                      <th>الدخول</th>
                      <th>النتيجة</th>
                      <th>الأثر</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.memory.recentSignals.map((s) => (
                      <tr key={s.id}>
                        <td className="num">{fmtTime(s.time).split(' · ')[0]}</td>
                        <td style={{ color: s.action === 'BUY' ? 'var(--green)' : 'var(--red)', fontWeight: 700, fontSize: 10 }}>
                          {s.action === 'BUY' ? 'شراء' : 'بيع'}
                        </td>
                        <td className="num">{fmtPrice(s.entry, data.coin.decimals)}</td>
                        <td className={`st-${s.status}`}>
                          {s.status === 'open' ? 'متابعة' : s.status === 'win' ? 'صحيحة' : s.status === 'loss' ? 'خاطئة' : 'محايدة'}
                        </td>
                        <td className="num">{s.pnlPct !== undefined ? fmtPct(s.pnlPct) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
